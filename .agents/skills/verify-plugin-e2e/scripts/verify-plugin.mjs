import { spawn, spawnSync } from 'node:child_process'
import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '../../../..')

const EXTENSION_DIR = path.resolve(process.env.EXTENSION_DIR ?? path.join(repoRoot, 'dist/extension'))
const API_SERVER = (process.env.API_SERVER ?? 'http://localhost:9981').replace(/\/+$/, '')
const API_TOKEN = process.env.API_TOKEN ?? 'test-admin-token'
const CDP_PORT = Number(process.env.CDP_PORT ?? 9230)

async function exists(filePath) {
  try {
    await access(filePath)
    return true
  }
  catch {
    return false
  }
}

async function resolveChromeBinary() {
  if (process.env.CHROME_BIN) {
    if (await exists(process.env.CHROME_BIN)) {
      return process.env.CHROME_BIN
    }
    throw new Error(`CHROME_BIN does not exist: ${process.env.CHROME_BIN}`)
  }

  for (const candidate of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [candidate], { encoding: 'utf8' })
    const found = res.status === 0 ? res.stdout.trim().split(/\r?\n/)[0] : ''
    if (found && await exists(found)) {
      return found
    }
  }

  const playwrightCache = path.join(os.homedir(), '.cache', 'ms-playwright')
  if (await exists(playwrightCache)) {
    const entries = (await readdir(playwrightCache)).filter(name => name.startsWith('chromium-')).sort().reverse()
    for (const entry of entries) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const full = path.join(playwrightCache, entry, rel)
        if (await exists(full)) {
          return full
        }
      }
    }
  }

  throw new Error('Chrome/Chromium binary not found. Set CHROME_BIN=/path/to/chrome.')
}

async function ensureApiServerReady() {
  const url = `${API_SERVER}/api/folders/all`
  const headers = { Authorization: `Bearer ${API_TOKEN}` }

  let res
  try {
    res = await fetch(url, { headers })
  }
  catch (err) {
    throw new Error(`API server not reachable at ${API_SERVER}. Start it with "pnpm dev:server". (${err.message})`)
  }

  // First call on a fresh local D1 database sets the admin token and returns 201
  if (res.status === 201) {
    res = await fetch(url, { headers })
  }

  if (!res.ok) {
    throw new Error(`API server auth check failed with HTTP ${res.status}: ${await res.text()}`)
  }
}

function startCrossOriginServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      // Intentionally omit Access-Control-Allow-Origin to exercise SingleFile background fetch fallback
      if (req.url === '/xorigin.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' })
        res.end(`.xorigin-box { border: 3px solid rgb(222, 111, 55); }`)
        return
      }
      if (req.url === '/xorigin-frame.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body><p>CROSS_ORIGIN_IFRAME_MARKER_777</p></body></html>`)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` })
    })
  })
}

function startMainFixtureServer(crossOrigin) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/iframe.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body><p id="frame-text">SAME_ORIGIN_IFRAME_MARKER_42</p></body></html>`)
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="description" content="Click Save Page full-path E2E description" />
  <title>Click Save Page E2E</title>
  <link rel="stylesheet" href="${crossOrigin}/xorigin.css" />
</head>
<body>
  <h1 class="xorigin-box">MAIN_PAGE_MARKER_99</h1>
  <iframe src="/iframe.html" width="300" height="80"></iframe>
  <iframe src="${crossOrigin}/xorigin-frame.html" width="300" height="80"></iframe>
</body>
</html>`)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, url: `http://localhost:${addr.port}/` })
    })
  })
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.id = 0
    this.pending = new Map()
    this.events = []
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl)
      this.ws.addEventListener('open', resolve)
      this.ws.addEventListener('error', reject)
      this.ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data)
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) {
            reject(new Error(msg.error.message))
          }
          else {
            resolve(msg.result)
          }
        }
        else if (msg.method) {
          this.events.push(msg)
        }
      })
    })
  }

  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    this.ws?.close()
  }
}

async function waitForCDP(port, timeoutMs = 15000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) {
        return await res.json()
      }
    }
    catch {}
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error('Timed out waiting for Chrome CDP endpoint')
}

async function waitForTarget(port, predicate, timeoutMs = 15000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`)
    const targets = await res.json()
    const match = predicate(targets)
    if (match) {
      return match
    }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error('Timed out waiting for matching CDP target')
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`)
  }
}

async function main() {
  const manifestPath = path.join(EXTENSION_DIR, 'manifest.json')
  assert(await exists(manifestPath), `Extension manifest not found at ${manifestPath}. Run "pnpm build:plugin" first.`)

  const chromeBin = await resolveChromeBinary()
  await ensureApiServerReady()

  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'web-archive-e2e-'))
  const { server: xoriginServer, origin: crossOrigin } = await startCrossOriginServer()
  const { server: fixtureServer, url: fixtureUrl } = await startMainFixtureServer(crossOrigin)

  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch,DisableDisableExtensionsExceptCommandLineSwitch',
    `--disable-extensions-except=${EXTENSION_DIR}`,
    `--load-extension=${EXTENSION_DIR}`,
    fixtureUrl,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  try {
    const version = await waitForCDP(CDP_PORT)
    console.log(`[1/6] Chromium started: ${version.Browser}`)

    // 1. Discover web-archive extension Service Worker
    let swTarget
    let swCdp
    let extId
    const deadline = Date.now() + 15000
    while (Date.now() < deadline && !swTarget) {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
      const targets = await res.json()
      for (const t of targets.filter(t => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'))) {
        const c = new CDPClient(t.webSocketDebuggerUrl)
        await c.connect()
        await c.send('Runtime.enable')
        const m = await c.send('Runtime.evaluate', {
          expression: 'JSON.stringify(chrome.runtime.getManifest())',
          returnByValue: true,
        })
        const manifest = m.result?.value ? JSON.parse(m.result.value) : null
        if (manifest?.name === 'web-archive') {
          swTarget = t
          swCdp = c
          extId = new URL(t.url).hostname
          break
        }
        c.close()
      }
      if (!swTarget) {
        await new Promise(r => setTimeout(r, 250))
      }
    }
    assert(Boolean(swTarget), 'web-archive extension Service Worker not found')
    console.log(`[2/6] Extension loaded: ${extId}`)

    // 2. Reload fixture page to capture all document_start console/runtime events
    const pageTarget = await waitForTarget(CDP_PORT, targets =>
      targets.find(t => t.type === 'page' && t.url.startsWith(fixtureUrl)))
    const pageCdp = new CDPClient(pageTarget.webSocketDebuggerUrl)
    await pageCdp.connect()
    await pageCdp.send('Runtime.enable')
    await pageCdp.send('Console.enable')
    await pageCdp.send('Page.enable')
    await pageCdp.send('Page.reload', { ignoreCache: true })
    await new Promise(r => setTimeout(r, 1500))

    const mainWorld = await pageCdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify({ hasSinglefileHooksLeak: "singlefileHooks" in window })',
      returnByValue: true,
    })
    const mainWorldState = JSON.parse(mainWorld.result.value)
    assert(!mainWorldState.hasSinglefileHooksLeak, 'Unexpected window.singlefileHooks leak in MAIN world')

    // 3. Open the real extension action popup while fixture page remains active
    await swCdp.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const win = await chrome.windows.getLastFocused();
        await chrome.action.openPopup({ windowId: win.id });
      })()`,
    })

    const popupUrl = `chrome-extension://${extId}/popup.html`
    const popupTarget = await waitForTarget(CDP_PORT, targets => targets.find(t => t.url === popupUrl))
    const popupCdp = new CDPClient(popupTarget.webSocketDebuggerUrl)
    await popupCdp.connect()
    await popupCdp.send('Runtime.enable')
    await popupCdp.send('Console.enable')
    await new Promise(r => setTimeout(r, 1000))

    // 4. Login via Popup UI, click "Save Page", select "uncategorized", click "Confirm"
    const uiFlow = await popupCdp.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const setVal = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };

        const loginInputs = Array.from(document.querySelectorAll('input'));
        setVal(loginInputs[0], ${JSON.stringify(API_SERVER)});
        setVal(loginInputs[1], ${JSON.stringify(API_TOKEN)});
        await new Promise(r => setTimeout(r, 200));
        const loginBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Save');
        if (!loginBtn) throw new Error('Login Save button not found');
        loginBtn.click();
        await new Promise(r => setTimeout(r, 1500));

        const savePageBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Save Page'));
        if (!savePageBtn) throw new Error('Save Page button not found');
        if (savePageBtn.disabled) throw new Error('Save Page button is disabled: ' + savePageBtn.textContent);
        savePageBtn.click();
        await new Promise(r => setTimeout(r, 1000));

        const titleInput = document.querySelector('input[name="title"]');
        const descInput = document.querySelector('textarea[name="pageDesc"]');
        const populatedTitle = titleInput?.value ?? '';
        const populatedDesc = descInput?.value ?? '';

        const cacheDeadline = Date.now() + 6000;
        while (Date.now() < cacheDeadline && !localStorage.getItem('folderList')) {
          await new Promise(r => setTimeout(r, 200));
        }
        await new Promise(r => setTimeout(r, 300));

        const folderTrigger = Array.from(document.querySelectorAll('button[role="combobox"]'))
          .find(b => b.textContent?.includes('Select a folder'));
        if (!folderTrigger) throw new Error('Folder combobox not found');
        folderTrigger.click();
        await new Promise(r => setTimeout(r, 500));

        const options = Array.from(document.querySelectorAll('[role="option"], [cmdk-item]'));
        if (options.length === 0) throw new Error('Folder list rendered no options');
        const chosenFolder = options[0].textContent?.trim();
        options[0].click();
        await new Promise(r => setTimeout(r, 400));

        const confirmBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Confirm');
        if (!confirmBtn) throw new Error('Confirm button not found');
        if (confirmBtn.disabled) throw new Error('Confirm button still disabled after selecting folder');
        confirmBtn.click();
        await new Promise(r => setTimeout(r, 800));

        return { populatedTitle, populatedDesc, chosenFolder };
      })()`,
    })
    if (uiFlow.exceptionDetails) {
      throw new Error(`Popup UI flow failed: ${uiFlow.exceptionDetails.exception?.description ?? uiFlow.exceptionDetails.text}`)
    }
    const flow = uiFlow.result.value
    assert(flow.populatedTitle === 'Click Save Page E2E', `Unexpected populated title: ${flow.populatedTitle}`)
    assert(flow.populatedDesc === 'Click Save Page full-path E2E description', `Unexpected populated description: ${flow.populatedDesc}`)
    console.log(`[3/6] Popup UI flow succeeded (folder: ${flow.chosenFolder})`)

    // 5. Wait for background task in chrome.storage.local to reach 'done'
    const taskRes = await swCdp.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const start = Date.now();
        while (Date.now() - start < 20000) {
          const { tasks } = await chrome.storage.local.get('tasks');
          if (Array.isArray(tasks) && tasks.length > 0) {
            const latest = tasks[tasks.length - 1];
            if (latest.status === 'done' || latest.status === 'failed') {
              return { elapsedMs: Date.now() - start, task: latest };
            }
          }
          await new Promise(r => setTimeout(r, 300));
        }
        const { tasks } = await chrome.storage.local.get('tasks');
        return { timedOut: true, tasks };
      })()`,
    })
    const taskInfo = taskRes.result.value
    assert(!taskInfo.timedOut, `Background save task timed out: ${JSON.stringify(taskInfo.tasks)}`)
    assert(taskInfo.task.status === 'done', `Background save task failed: ${JSON.stringify(taskInfo.task)}`)
    console.log(`[4/6] Background task done in ${taskInfo.task.endTimeStamp - taskInfo.task.startTimeStamp} ms`)

    // 6. Verify persisted D1 record and R2 HTML archive content
    const queryRes = await fetch(`${API_SERVER}/api/pages/query_by_url`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pageUrl: fixtureUrl }),
    })
    assert(queryRes.ok, `query_by_url failed with HTTP ${queryRes.status}`)
    const queryJson = await queryRes.json()
    const savedPage = queryJson?.data?.[0]
    assert(Boolean(savedPage?.id), `Saved page not found in server response: ${JSON.stringify(queryJson)}`)

    const contentRes = await fetch(`${API_SERVER}/api/pages/content?pageId=${savedPage.id}`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    })
    assert(contentRes.ok, `/api/pages/content failed with HTTP ${contentRes.status}`)
    const html = await contentRes.text()
    assert(html.includes('MAIN_PAGE_MARKER_99'), 'Archived HTML missing main page marker')
    assert(html.includes('SAME_ORIGIN_IFRAME_MARKER_42'), 'Archived HTML missing same-origin iframe content')
    assert(html.includes('CROSS_ORIGIN_IFRAME_MARKER_777'), 'Archived HTML missing cross-origin iframe content')
    assert(
      html.includes('rgb(222,111,55)') || html.includes('rgb(222, 111, 55)'),
      'Archived HTML missing inlined cross-origin CSS',
    )
    console.log(`[5/6] Server D1 + R2 archive verified (pageId=${savedPage.id}, htmlLen=${html.length})`)

    const pageErrors = pageCdp.events.filter(e =>
      e.method === 'Runtime.exceptionThrown'
      || (e.method === 'Console.messageAdded' && e.params.message.level === 'error'),
    )
    const swErrors = swCdp.events.filter(e => e.method === 'Runtime.exceptionThrown')
    const popupErrors = popupCdp.events.filter(e => e.method === 'Runtime.exceptionThrown')
    assert(pageErrors.length === 0, `Page console/runtime errors: ${JSON.stringify(pageErrors)}`)
    assert(swErrors.length === 0, `Service Worker exceptions: ${JSON.stringify(swErrors)}`)
    assert(popupErrors.length === 0, `Popup exceptions: ${JSON.stringify(popupErrors)}`)
    console.log('[6/6] Zero errors across page, Service Worker, and Popup. PASS!')

    swCdp.close()
    pageCdp.close()
    popupCdp.close()
  }
  finally {
    const exitPromise = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill('SIGTERM')
    await Promise.race([exitPromise, new Promise(r => setTimeout(r, 3000))])
    fixtureServer.close()
    xoriginServer.close()
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((err) => {
  console.error('E2E VERIFICATION FAILED:', err)
  process.exit(1)
})
