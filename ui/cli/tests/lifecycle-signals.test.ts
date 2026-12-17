/** @file Behavioral tests for registerSignalHandlers exit codes and idempotence */

import assert from 'node:assert'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// The cleanup guard (`cleanupInProgress`) is module-private, so each signal runs in a
// fresh child process. `process.exit` is recorded instead of terminating, which keeps
// the cleanup contract observable and lets the SIGINT case also prove idempotence.
const lifecycleUrl = new URL('../src/client/lifecycle.ts', import.meta.url)
const cliDir = fileURLToPath(new URL('..', import.meta.url))

const runInChild = (script: string): { stderr: string; stdout: string } => {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    { cwd: cliDir, encoding: 'utf8', timeout: 10_000 }
  )
  return { stderr: result.stderr, stdout: result.stdout }
}

await describe('registerSignalHandlers', async () => {
  await it('should exit 130 on SIGINT, idempotently', () => {
    const { stderr, stdout } = runInChild(`
      import { registerSignalHandlers } from ${JSON.stringify(lifecycleUrl.href)}
      const codes = []
      process.exit = (code) => {
        codes.push(code)
      }
      registerSignalHandlers()
      process.emit('SIGINT')
      process.emit('SIGINT')
      console.log(JSON.stringify(codes))
    `)
    assert.deepStrictEqual(
      JSON.parse(stdout.trim()),
      [130],
      `unexpected exit codes; stderr: ${stderr}`
    )
  })

  await it('should exit 143 on SIGTERM', () => {
    const { stderr, stdout } = runInChild(`
      import { registerSignalHandlers } from ${JSON.stringify(lifecycleUrl.href)}
      const codes = []
      process.exit = (code) => {
        codes.push(code)
      }
      registerSignalHandlers()
      process.emit('SIGTERM')
      console.log(JSON.stringify(codes))
    `)
    assert.deepStrictEqual(
      JSON.parse(stdout.trim()),
      [143],
      `unexpected exit codes; stderr: ${stderr}`
    )
  })
})
