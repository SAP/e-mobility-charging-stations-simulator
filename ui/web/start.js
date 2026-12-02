import finalhandler from 'finalhandler'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { env } from 'node:process'
import { fileURLToPath } from 'node:url'
import serveStatic from 'serve-static'

const UI_DEV_SERVER_PORT = 3030

const isCFEnvironment = env.VCAP_APPLICATION != null
const PORT = isCFEnvironment ? Number.parseInt(env.PORT) : UI_DEV_SERVER_PORT
const uiPath = join(dirname(fileURLToPath(import.meta.url)), './dist')

const indexHtml = readFileSync(join(uiPath, 'index.html'))
const serve = serveStatic(uiPath)

// Security headers applied to every response. CSP is intentionally permissive
// where the app needs it (inline styles for the shell, connect-src covers the
// configured UI server's WebSocket) and restrictive everywhere else.
const securityHeaders = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '),
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': [
    'accelerometer=()',
    'camera=()',
    'geolocation=()',
    'microphone=()',
    'payment=()',
    'usb=()',
  ].join(', '),
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
}

// Old client routes use business identifiers that may contain periods.
const legacyStationRoute =
  /^\/(?:show-details|change-configuration|set-supervision-url)\/[^/]+\/[^/]+\/?$/
const assetExtension = /\.[a-z0-9]+$/i

const server = createServer((req, res) => {
  for (const [name, value] of Object.entries(securityHeaders)) {
    res.setHeader(name, value)
  }

  serve(req, res, () => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      finalhandler(req, res)()
      return
    }

    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }

    // Missing assets return a real 404; old station URLs still need the SPA shell.
    if (assetExtension.test(url.pathname) && !legacyStationRoute.test(url.pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }

    // SPA fallback: only for requests that accept HTML.
    const acceptsHtml = (req.headers.accept ?? '').includes('text/html')
    if (!acceptsHtml) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(indexHtml)
  })
})

server.listen(PORT, () => {
  console.info(`Web UI running at: http://localhost:${server.address().port}`)
})
