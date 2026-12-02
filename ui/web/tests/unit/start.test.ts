/**
 * @file HTTP regressions for legacy station URLs and static asset fallbacks.
 * @description Exercises the production HTTP server with isolated routes and asset fixtures.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { IncomingHttpHeaders } from 'node:http'

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const webPath = resolve(__dirname, '../..')
const shell = '<!doctype html><html><body>Charging stations</body></html>'
const asset = 'console.log("Static asset")\n'
const legacyRoutes = [
  '/show-details/hash.01/station.01',
  '/change-configuration/hash.01/station.01',
  '/set-supervision-url/hash.01/station.01',
]

interface HttpResponse {
  body: string
  headers: IncomingHttpHeaders
  statusCode: number | undefined
}

let fixturePath: string | undefined
let serverProcess: ChildProcessWithoutNullStreams | undefined
let port: number

/**
 * Sends an HTTP request to the isolated server.
 * @param path - Request path
 * @param method - HTTP method
 * @param accept - Accepted response media type
 * @returns Status, headers and response body
 */
function getResponse (path: string, method = 'GET', accept = 'text/html'): Promise<HttpResponse> {
  return new Promise<HttpResponse>((resolve, reject) => {
    const req = request({ headers: { accept }, hostname: '127.0.0.1', method, path, port }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
      })
      res.on('error', reject)
      res.on('end', () => {
        resolve({ body, headers: res.headers, statusCode: res.statusCode })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * Waits for the server to report its allocated listening port.
 * @param child - Isolated server process
 * @returns Listening port
 */
function waitForPort (child: ChildProcessWithoutNullStreams): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let output = ''
    let errors = ''
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onExit = () => {
      cleanup()
      reject(new Error(`Web server exited before listening: ${errors}`))
    }
    const onData = (chunk: string) => {
      output += chunk
      const match = /Web UI running at: http:\/\/localhost:(\d+)/.exec(output)
      if (match != null) {
        cleanup()
        resolve(Number(match[1]))
      }
    }
    const onStderr = (chunk: string) => {
      errors += chunk
    }
    /** Removes readiness listeners after startup or failure. */
    function cleanup () {
      child.off('error', onError)
      child.off('exit', onExit)
      child.stdout.off('data', onData)
      child.stderr.off('data', onStderr)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.on('error', onError)
    child.on('exit', onExit)
    child.stdout.on('data', onData)
    child.stderr.on('data', onStderr)
  })
}

beforeAll(async () => {
  fixturePath = await mkdtemp(join(tmpdir(), 'web-start-http-'))
  await mkdir(join(fixturePath, 'dist/assets'), { recursive: true })
  await Promise.all([
    copyFile(join(webPath, 'start.js'), join(fixturePath, 'start.mjs')),
    symlink(join(webPath, 'node_modules'), join(fixturePath, 'node_modules'), 'junction'),
    writeFile(join(fixturePath, 'dist/index.html'), shell),
    writeFile(join(fixturePath, 'dist/assets/present.js'), asset),
    writeFile(join(fixturePath, 'outside.txt'), 'Must not be served'),
  ])
  serverProcess = spawn(process.execPath, [join(fixturePath, 'start.mjs')], {
    env: { ...process.env, PORT: '0', VCAP_APPLICATION: '{}' },
    stdio: 'pipe',
  })
  serverProcess.stdin.end()
  port = await waitForPort(serverProcess)
})

afterAll(async () => {
  const child = serverProcess
  try {
    if (child != null && child.exitCode == null && child.signalCode == null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    }
  } finally {
    if (fixturePath != null) {
      await rm(fixturePath, { force: true, recursive: true })
    }
  }
})

describe('web server SPA fallback', () => {
  it.each(legacyRoutes)('should serve the HTML shell for GET %s', async path => {
    const response = await getResponse(path)

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(response.body).toBe(shell)
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['x-frame-options']).toBe('DENY')
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'")
  })

  it.each(legacyRoutes)('should serve the same status without a body for HEAD %s', async path => {
    const response = await getResponse(path, 'HEAD')

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(response.body).toBe('')
  })

  it('should still serve existing static assets before the HTML fallback', async () => {
    const response = await getResponse('/assets/present.js')
    const head = await getResponse('/assets/present.js', 'HEAD')

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('javascript')
    expect(response.body).toBe(asset)
    expect(head.statusCode).toBe(200)
    expect(head.body).toBe('')
  })

  it.each([
    '/assets/missing.js',
    '/assets/missing.css',
    '/missing.svg',
    '/show-details/station.01',
    '/show-details/hash/station.01/missing.js',
  ])('should return a real 404 for missing assets or incomplete route shapes: %s', async path => {
    const response = await getResponse(path)

    expect(response.statusCode).toBe(404)
    expect(response.body).toBe('Not Found')
  })

  it('should return a 404 without a body for a missing asset HEAD request', async () => {
    const response = await getResponse('/assets/missing.js', 'HEAD')

    expect(response.statusCode).toBe(404)
    expect(response.body).toBe('')
  })

  it.each([...legacyRoutes, '/show-details/hash/station', '/unknown-route'])(
    'should not send the HTML shell when GET %s does not accept HTML',
    async path => {
      const response = await getResponse(path, 'GET', 'application/json')

      expect(response.statusCode).toBe(404)
      expect(response.body).toBe('Not Found')
    }
  )

  it.each(['/', legacyRoutes[0], '/assets/present.js'])(
    'should preserve the unsupported POST response for %s',
    async path => {
      const response = await getResponse(path, 'POST')

      expect(response.statusCode).toBe(404)
      expect(response.body).toContain('Cannot POST')
    }
  )

  it.each([
    '/assets/%2e%2e/%2e%2e/outside.txt',
    `/assets/${encodeURIComponent('../../outside.txt')}`,
  ])('should not serve files outside the static root for %s', async path => {
    const response = await getResponse(path)

    expect(response.statusCode).toBe(404)
    expect(response.body).toBe('Not Found')
  })
})
