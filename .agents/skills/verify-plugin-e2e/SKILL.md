---
name: verify-plugin-e2e
description: Guide for coding agents to proactively verify the web-archive browser extension in a real Chromium instance against the local dev server during development, using native Node CDP (zero Playwright, Puppeteer, or MCP dependencies). Use after modifying plugin build config, manifest, background/content scripts, SingleFile integration, or popup UI flows.
---

# Proactive Plugin Verification During Development (Native Node CDP)

Use this skill during plugin development to verify real browser behavior before finishing a change. Instead of relying on Playwright, Puppeteer, or `chrome-devtools-mcp`, drive a local Chromium instance directly via Node 22+ native `fetch` and `WebSocket` over Chrome DevTools Protocol (CDP).

## When to Run Proactive Verification

- After editing `packages/plugin/wxt.config.ts`, `manifest` fields, or `entrypoints/`.
- After changing `background/`, `content-scripts/`, `webext-bridge` contracts, or SingleFile scripts under `packages/plugin/lib/`.
- After modifying Popup UI flows (login, folder/tag selection, task submission, history).
- Whenever build output alone is not enough to prove runtime behavior in Chrome MV3.

## Development Verification Workflow

### 1. Prepare Extension Build & Local Server

1. Build the extension artifact (`dist/extension`):
   ```bash
   pnpm build:plugin
   ```
2. Ensure local D1 migrations have been applied (once per clean workspace):
   ```bash
   pnpm --filter=server exec wrangler d1 migrations apply DB --local
   ```
3. Start the local API dev server (`http://localhost:9981`) in the background:
   ```bash
   pnpm dev:server
   ```
4. If testing against a fresh local D1 database, initialize the admin token by calling `GET http://localhost:9981/api/folders/all` with `Authorization: Bearer <token>`. The first request returns `201` (token registered); the second returns `200`.

### 2. Launch Chromium with the Unpacked Extension

Locate a local Chrome or Chromium binary (`CHROME_BIN`, system `PATH`, or `~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome`) and launch it with an isolated temporary `--user-data-dir`:

```text
--headless=new
--no-sandbox
--disable-gpu
--user-data-dir=<temp-dir>
--remote-debugging-port=<port>
--disable-features=DisableLoadExtensionCommandLineSwitch,DisableDisableExtensionsExceptCommandLineSwitch
--disable-extensions-except=<repo>/dist/extension
--load-extension=<repo>/dist/extension
<target-url>
```

### 3. Drive the Three CDP Targets

Query `http://127.0.0.1:<port>/json/list` and connect to the needed WebSocket targets using Node's native `WebSocket`:

1. **Extension Service Worker (`background.js`)**
   - Do **not** blindly pick the first `service_worker` target; Chromium may load built-in extensions (e.g. `Gemini in Chrome`).
   - Connect to each `chrome-extension://` `service_worker` and match `chrome.runtime.getManifest().name === 'web-archive'`.
   - Use this target to open the real popup (`chrome.action.openPopup({ windowId })`), inspect `chrome.storage.local`, and capture SW exceptions (`Runtime.exceptionThrown`).
2. **Real Action Popup (`chrome-extension://<id>/popup.html`)**
   - Always open it via `chrome.action.openPopup({ windowId })` from the SW so the target web page remains the active tab. Opening `popup.html` in a regular tab makes `scrape-available` evaluate to `false` (`Save Page (Not Available)`).
   - Drive real DOM interactions via `Runtime.evaluate` (use the native `HTMLInputElement.prototype.value` setter + `input`/`change` events for React controlled inputs).
3. **Target Web Page**
   - Enable `Runtime`, `Console`, and `Page`, then reload (`Page.reload({ ignoreCache: true })`) to capture `document_start` injection errors such as blocked `web_accessible_resources`.
   - Verify no unintended globals leak into the page's `MAIN` world (e.g. `"singlefileHooks" in window` should be `false`).

### 4. Design Scenario-Specific Checks

Adapt your verification script to the feature you changed:

- **SingleFile cross-origin & iframe capture**: Serve a local fixture page with a same-origin iframe, a cross-origin iframe, and a cross-origin stylesheet with **no** `Access-Control-Allow-Origin` header. Verify the archived HTML fetched from `GET /api/pages/content?pageId=<id>` contains all markers and the inlined cross-origin CSS.
- **Full Popup-to-Server Save flow**: Log in via Popup UI -> click `Save Page` -> verify `title` and `pageDesc` auto-populate via `webext-bridge` -> select a folder -> click `Confirm` -> poll `chrome.storage.local.get('tasks')` until `status === 'done'` -> verify `POST /api/pages/query_by_url` and `GET /api/pages/content?pageId=<id>`.
- **Error-free execution**: Assert zero `Runtime.exceptionThrown` and console error events across the web page, Service Worker, and Popup.

### 5. Clean Up

Always terminate the Chromium process, delete the temporary `--user-data-dir`, and stop the background `pnpm dev:server` process when finished.

## Project-Specific Caveats

- **Task statuses**: Background tasks in `chrome.storage.local.get('tasks')` transition through `'init' | 'scraping' | 'uploading' | 'done' | 'failed'` (not `'success'`).
- **Folder combobox**: `FolderSelectWithCache.tsx` waits ~2s before resolving `get-all-folders` into `localStorage.folderList`, and the Tag input also renders a `button[role="combobox"]`. Wait for `localStorage.folderList` and match the folder trigger specifically (e.g. text containing `Select a folder`).
- **SingleFile `browser.runtime.onMessage` in Chrome**: `single-file-background.js` and `single-file-extension-frames.js` return Promises from `onMessage` listeners. If cross-origin CSS or iframe capture hangs or returns empty in Chrome, check `dist/extension/background.js` to ensure WXT auto-imports did not rewrite `browser` to raw `chrome`.

## Reference Baseline Script

A zero-dependency baseline script implementing the full `Save Page` + cross-origin/iframe + R2 verification flow is included at:

```bash
node .agents/skills/verify-plugin-e2e/scripts/verify-plugin.mjs
```

Run it directly as a quick sanity check during development, or copy and adapt it into a temporary scratch script when verifying new UI states, edge cases, or bug fixes.

Supported environment overrides: `CHROME_BIN`, `EXTENSION_DIR`, `API_SERVER`, `API_TOKEN`, `CDP_PORT`.
