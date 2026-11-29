import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// The app never talks to a network. In production the CSP is written into
// index.html so the browser enforces it; in development it is left off,
// because Vite's HMR needs a websocket and an inline bootstrap script.
// frame-ancestors is deliberately absent: browsers ignore it when it arrives
// through a <meta> tag and log an error. The Tauri build sends it as a header,
// where it is honoured.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

function contentSecurityPolicy() {
  return {
    name: 'vault-csp',
    apply: 'build' as const,
    transformIndexHtml(html: string) {
      return {
        html,
        tags: [
          {
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP },
            injectTo: 'head-prepend' as const,
          },
        ],
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), contentSecurityPolicy()],
  test: {
    // The tests use the real scrypt work factor, so a single unlock takes
    // about a second. Under load that stretches, and the default 5s timeout
    // would fail a test that runs four derivations.
    testTimeout: 30000,
  },
})
