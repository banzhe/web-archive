import { resolve } from 'node:path'
import process from 'node:process'
import { type UserConfig, defineConfig } from 'wxt'
import { viteStaticCopy } from 'vite-plugin-static-copy'

const isFirefox = process.argv.includes('firefox')

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  // Prevent unimport from rewriting bare `browser` inside prebuilt SingleFile scripts under lib/
  imports: {
    exclude: [/[/\\]lib[/\\]/],
  } as UserConfig['imports'],
  manifestVersion: 3,
  outDir: resolve(__dirname, '../../dist'),
  outDirTemplate: isFirefox ? 'extension-firefox' : 'extension',
  alias: {
    '~': resolve(__dirname),
  },
  manifest: ({ browser }) => ({
    name: 'web-archive',
    author: 'Ray-D-Song',
    description: 'SingleFile with categories and exhibition pages',
    version: '0.1.2',
    icons: {
      16: 'assets/icon.png',
      48: 'assets/icon.png',
      64: 'assets/icon.png',
      128: 'assets/icon.png',
    },
    action: {
      default_icon: 'assets/icon.png',
    },
    host_permissions: ['<all_urls>'],
    permissions: ['activeTab', 'storage', 'tabs', 'scripting'],
    content_scripts: [
      {
        matches: ['<all_urls>'],
        run_at: 'document_start',
        js: [
          'lib/browser-polyfill.min.js',
          'lib/single-file-frames.js',
          'lib/single-file-extension-frames.js',
        ],
        all_frames: true,
        match_about_blank: true,
        match_origin_as_fallback: true,
      },
      {
        matches: ['<all_urls>'],
        run_at: 'document_start',
        js: ['lib/single-file-hooks-frames.js'],
        all_frames: true,
        match_about_blank: true,
        match_origin_as_fallback: true,
        world: 'MAIN',
      },
    ],
    web_accessible_resources: [
      {
        matches: ['<all_urls>'],
        resources: ['lib/single-file-hooks-frames.js'],
      },
    ],
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: '{bafa7bca-e0ab-44f2-a343-4a6b7b52ba24}',
              strict_min_version: '109.0',
            },
          },
        }
      : {}),
  }),
  vite: () => ({
    plugins: [
      viteStaticCopy({
        targets: [
          {
            src: [
              'lib/browser-polyfill.min.js',
              'lib/single-file-frames.js',
              'lib/single-file-extension-frames.js',
              'lib/single-file-hooks-frames.js',
              'lib/single-file.js',
              'lib/single-file-extension-core.js',
              'lib/single-file-zip.min.js',
              'lib/single-file-z-worker.js',
            ],
            dest: 'lib',
          },
          { src: 'assets', dest: '.' },
        ],
      }),
    ],
  }),
})
