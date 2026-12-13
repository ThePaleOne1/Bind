import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// GitHub Pages serves from /<repo>/ — the deploy workflow sets VITE_BASE.
const base = process.env.VITE_BASE ?? '/'

// Build stamp: short commit hash in CI, "local" on a dev machine. Also written to
// dist/version.json so the running app can ask the server which build is live.
const buildId = (process.env.GITHUB_SHA ?? 'local').slice(0, 7)
const buildTime = new Date().toISOString()
const version = process.env.npm_package_version ?? '0.0.0'
const versionJson = () => ({
  name: 'version-json',
  generateBundle() {
    ;(this as any).emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ version, id: buildId, time: buildTime }) })
  },
})

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __BUILD_ID__: JSON.stringify(buildId),
    __BUILD_TIME__: JSON.stringify(buildTime),
  },
  base,
  plugins: [
    react(),
    versionJson(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/*.png', 'favicon.svg'],
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,wasm}'],
        // onnxruntime's wasm (11 MB) ships in the bundle but is loaded from the CDN; leaving it
        // in the precache list fails the build on the size limit
        globIgnores: ['**/ort-*.wasm'],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        navigateFallback: `${base}index.html`,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/assets\.tcgdex\.net\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'card-images',
              expiration: { maxEntries: 4000, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            urlPattern: /^https:\/\/api\.tcgdex\.net\/.*/i,
            handler: 'NetworkFirst',
            options: { cacheName: 'card-api', networkTimeoutSeconds: 8 },
          },
          {
            urlPattern: /^https:\/\/cdn\.jsdelivr\.net\/.*/i,
            handler: 'CacheFirst',
            options: { cacheName: 'ocr-engine', expiration: { maxAgeSeconds: 60 * 60 * 24 * 365 } },
          },
          {
            // the corner networks: a few MB; the URL carries the build id so a new build is a new entry
            urlPattern: /\/models\/.*\.onnx(\?.*)?$/i,
            handler: 'CacheFirst',
            options: { cacheName: 'models', expiration: { maxEntries: 4, maxAgeSeconds: 60 * 60 * 24 * 365 } },
          },
        ],
      },
      manifest: {
        name: 'Bind — Card Collection',
        short_name: 'Bind',
        description: 'Scan, sort and value your Pokémon card collection by artist.',
        theme_color: '#071411',
        background_color: '#071411',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        orientation: 'any',
        start_url: base,
        scope: base,
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
        shortcuts: [
          { name: 'Scan', url: `${base}#/scan`, icons: [{ src: 'icons/icon-192.png', sizes: '192x192' }] },
          { name: 'Binder', url: `${base}#/binder`, icons: [{ src: 'icons/icon-192.png', sizes: '192x192' }] },
        ],
      },
    }),
  ],
  server: { port: 5173 },
  build: { target: 'es2020', sourcemap: false },
})
