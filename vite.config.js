import { execSync } from 'node:child_process'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

/* Which build am I looking at?
   An installed PWA keeps serving the version it has until the service worker
   takes over on a real relaunch, so "it is fixed" and "I can see the fix" are
   different claims — twice now a deployed change was reported as missing when it
   was simply the cached build. The commit and the time it was built are stamped
   in at build time and shown in the panel, so the question is answerable at a
   glance instead of by argument. */
const commit = (() => {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch (e) {
    // No git in the build environment: the workflow still knows the SHA.
    return (process.env.GITHUB_SHA || 'dev').slice(0, 7)
  }
})()
const builtAt = new Date().toISOString()

// GitHub Pages serves project sites from /<repo-name>/. `base` MUST match the
// repository name exactly, or the assets 404 in production and the page stays
// black. Everything derives from it: the local graph.json fallback, the PWA
// scope, and the Spotify OAuth redirect URI.
const base = '/new-release-radio/'

export default defineConfig({
  base,
  define: {
    __BUILD_COMMIT__: JSON.stringify(commit),
    __BUILD_TIME__: JSON.stringify(builtAt),
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      includeAssets: ['favicon.svg', 'favicon-48-v3.png', 'apple-touch-icon-180-v3.png'],
      manifest: {
        id: base,
        name: 'New Release Radio',
        short_name: 'Radio',
        description: 'Endless radio over the New Release Atlas archive.',
        lang: 'en',
        dir: 'ltr',
        start_url: base,
        scope: base,
        display: 'standalone',
        orientation: 'any',
        theme_color: '#0d0d0f',
        background_color: '#0d0d0f',
        categories: ['music', 'entertainment'],
        // The icon file names carry a version. Changing artwork under the SAME
        // URL is invisible to an installed app: Android compares manifest
        // fields, sees nothing new, and the launcher keeps the bitmap it
        // downloaded at install time. New URLs are what makes the update
        // detectable. Bump the suffix whenever the artwork changes.
        icons: [
          { src: 'pwa-192-v3.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'pwa-512-v3.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'pwa-1024-v3.png', sizes: '1024x1024', type: 'image/png', purpose: 'any' },
          { src: 'pwa-maskable-192-v3.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: 'pwa-maskable-512-v3.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // App shell + the vendored graph snapshot: the walk keeps working
        // offline (playback obviously still needs the network).
        globPatterns: ['**/*.{js,css,html,svg,png,ico,json,webmanifest,woff2}'],
        navigateFallback: `${base}index.html`,
        cleanupOutdatedCaches: true,
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        runtimeCaching: [
          {
            // Cover art (Spotify oEmbed thumbnails / CDN images): cache-first,
            // they never change for a given track.
            urlPattern: ({ url }) => /(^|\.)scdn\.co$/.test(url.hostname) || url.hostname === 'open.spotify.com',
            handler: 'CacheFirst',
            options: {
              cacheName: 'cover-art',
              expiration: { maxEntries: 400, maxAgeSeconds: 60 * 60 * 24 * 60 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
})
