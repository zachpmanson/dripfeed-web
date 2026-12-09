import { execSync } from 'node:child_process'
import { defineConfig } from 'vitest/config'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'

// Short git sha + build time, visible in the settings popup. Prefer env vars
// (the nix build passes the flake's locked rev + commit date via VITE_* since
// `src = lib.cleanSource` strips .git, so execSync would fail there); fall
// back to a live git query for local dev.
function gitSha(): string {
  if (process.env.VITE_GIT_SHA) {
    // Prefer a short form (the flake passes the full 40-char locked rev).
    return process.env.VITE_GIT_SHA.slice(0, 7)
  }
  try {
    return execSync('git rev-parse --short HEAD').toString().trim()
  } catch {
    return 'unknown'
  }
}

function buildTime(): string {
  if (process.env.VITE_BUILD_TIME) {
    // Unix-seconds timestamp from the nix flake (self.lastModified);
    // format to ISO. Plain strings (e.g. tests) pass through.
    const t = process.env.VITE_BUILD_TIME
    if (/^\d+$/.test(t)) return new Date(Number(t) * 1000).toISOString()
    return t
  }
  return new Date().toISOString()
}

export default defineConfig({
  test: {
    // Vitest otherwise stubs even ?raw CSS imports to an empty string.
    css: { include: [/index\.css\?raw$/] },
  },
  define: {
    __GIT_SHA__: JSON.stringify(gitSha()),
    __BUILD_TIME__: JSON.stringify(buildTime()),
  },
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    strictPort: true,
    proxy: {
      '^/api/v1(?:/|$)': {
        target: 'http://127.0.0.1:8787',
        configure(proxy) {
          proxy.on('proxyReq', (req) => {
            for (const name of [
              'Authorization',
              'Cookie',
              'Proxy-Authorization',
              'Remote-User',
              'X-Forwarded-User',
              'X-Auth-Request-User',
              'X-Auth-Request-Email',
            ]) {
              req.removeHeader(name)
            }
          })
        },
      },
    },
  },
})
