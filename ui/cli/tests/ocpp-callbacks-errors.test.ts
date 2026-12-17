/** @file Behavioral tests for CLI error handling through the real handleActionErrors */

import { Command } from 'commander'
import assert from 'node:assert'
import process from 'node:process'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

const errorSpy = mock.fn<(error: unknown) => void>()
const outputSpy = mock.fn<(payload: unknown) => void>()
const executeCommand = mock.fn((): Promise<void> => Promise.resolve())
const loadConfig = mock.fn((): Promise<unknown> =>
  Promise.resolve({ host: 'localhost', port: 8080 })
)

// Node 22 (CI matrix) ignores mock.module options.exports; namedExports is the only
// option functional on the supported Node matrix (deprecated in the Node 26 types).
/* eslint-disable @typescript-eslint/no-deprecated -- see above */
mock.module('../src/output/formatter.js', {
  namedExports: { createFormatter: () => ({ error: errorSpy, output: outputSpy }) },
})
mock.module('../src/client/lifecycle.js', { namedExports: { executeCommand } })
mock.module('../src/config/loader.js', { namedExports: { loadConfig } })
/* eslint-enable @typescript-eslint/no-deprecated */

const { createOcppCommands } = await import('../src/commands/ocpp.js')

const buildProgram = (): Command => {
  const program = new Command()
  program.exitOverride()
  program.addCommand(createOcppCommands(program))
  return program
}

await describe('ocpp callback error handling', async () => {
  const originalExitCode = process.exitCode

  beforeEach(() => {
    errorSpy.mock.resetCalls()
    outputSpy.mock.resetCalls()
    executeCommand.mock.resetCalls()
    loadConfig.mock.resetCalls()
    process.exitCode = 0
  })

  afterEach(() => {
    process.exitCode = originalExitCode
  })

  await it('should report validation errors and set exit code without dispatching', async () => {
    await buildProgram().parseAsync(['ocpp', 'authorize'], { from: 'user' })
    assert.strictEqual(errorSpy.mock.callCount(), 1)
    const [error] = errorSpy.mock.calls[0].arguments
    assert.match(String(error), /--id-tag is required/)
    assert.strictEqual(outputSpy.mock.callCount(), 0)
    assert.strictEqual(executeCommand.mock.callCount(), 0)
    assert.strictEqual(process.exitCode, 1)
  })
})
