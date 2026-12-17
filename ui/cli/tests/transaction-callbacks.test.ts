/** @file Behavioral tests for transaction command callbacks */

import type { UIServerConfigurationSection } from 'ui-common'

import { Command } from 'commander'
import assert from 'node:assert'
import { beforeEach, describe, it, mock } from 'node:test'
import { OCPPVersion, ProcedureName } from 'ui-common'

const CONFIG = { host: 'localhost', port: 8080 } as UIServerConfigurationSection

const runAction =
  mock.fn<
    (
      program: Command,
      procedureName: ProcedureName,
      payload: Record<string, unknown>,
      rawPayload?: string,
      config?: unknown
    ) => Promise<void>
  >()
const handleActionErrors = mock.fn(async (_program: Command, fn: () => Promise<void>) => {
  await fn()
})
const resolveOcppVersionFromProgram = mock.fn<
  (
    program: Command,
    hashIds: string[]
  ) => Promise<{
    config: UIServerConfigurationSection
    ocppVersion: OCPPVersion
    resolvedHashIds: string[]
  }>
>(() =>
  Promise.resolve({
    config: CONFIG,
    ocppVersion: OCPPVersion.VERSION_201,
    resolvedHashIds: [],
  })
)
const parseInteger = mock.fn((value: string) => Number(value))

// Node 22 (CI matrix) ignores mock.module options.exports; namedExports is the only
// option functional on the supported Node matrix (deprecated in the Node 26 types).
/* eslint-disable @typescript-eslint/no-deprecated -- see above */
mock.module('../src/commands/action.js', {
  namedExports: { handleActionErrors, parseInteger, resolveOcppVersionFromProgram, runAction },
})
/* eslint-enable @typescript-eslint/no-deprecated */

const { createTransactionCommands } = await import('../src/commands/transaction.js')

const buildProgram = (): Command => {
  const program = new Command()
  program.exitOverride()
  program.addCommand(createTransactionCommands(program))
  return program
}

const setVersion = (ocppVersion: OCPPVersion) => {
  resolveOcppVersionFromProgram.mock.mockImplementation(() =>
    Promise.resolve({
      config: CONFIG,
      ocppVersion,
      resolvedHashIds: [],
    })
  )
}

await describe('transaction callbacks', async () => {
  beforeEach(() => {
    runAction.mock.resetCalls()
    resolveOcppVersionFromProgram.mock.resetCalls()
    setVersion(OCPPVersion.VERSION_201)
  })

  await describe('start', async () => {
    await it('should resolve the version and dispatch a 2.0.x transaction event', async () => {
      await buildProgram().parseAsync(
        ['transaction', 'start', '--connector-id', '3', '--id-tag', 'TAG', '--evse-id', '7'],
        { from: 'user' }
      )
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 1)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [program, procedureName, payload, rawPayload, config] =
        runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.TRANSACTION_EVENT)
      assert.strictEqual(config, CONFIG)
      assert.strictEqual(rawPayload, undefined)
      assert.strictEqual((payload.idToken as { idToken: string }).idToken, 'TAG')
      assert.strictEqual(payload.connectorId, 3)
      assert.strictEqual(payload.evseId, 7)
      assert.strictEqual(payload.eventType, 'Started')
      assert.ok(program instanceof Command)
    })

    await it('should dispatch a 1.6 start transaction', async () => {
      setVersion(OCPPVersion.VERSION_16)
      await buildProgram().parseAsync(
        ['transaction', 'start', '--connector-id', '3', '--id-tag', 'TAG'],
        { from: 'user' }
      )
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.START_TRANSACTION)
      assert.strictEqual(payload.idTag, 'TAG')
      assert.strictEqual(payload.connectorId, 3)
    })

    await it('should require a connector ID', async () => {
      await assert.rejects(
        () =>
          buildProgram().parseAsync(['transaction', 'start', '--id-tag', 'TAG'], { from: 'user' }),
        /--connector-id is required/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should require an ID tag', async () => {
      await assert.rejects(
        () =>
          buildProgram().parseAsync(['transaction', 'start', '--connector-id', '3'], {
            from: 'user',
          }),
        /--id-tag is required/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should pass a raw payload through unchanged', async () => {
      await buildProgram().parseAsync(['transaction', 'start', 'aaa', '-p', '{"x":1}'], {
        from: 'user',
      })
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 0)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.START_TRANSACTION)
      assert.strictEqual(rawPayload, '{"x":1}')
      assert.deepStrictEqual(payload, { hashIds: ['aaa'] })
    })

    await it('should forward resolved hash IDs to start', async () => {
      resolveOcppVersionFromProgram.mock.mockImplementation(() =>
        Promise.resolve({
          config: CONFIG,
          ocppVersion: OCPPVersion.VERSION_201,
          resolvedHashIds: ['resolved-hash-id'],
        })
      )
      await buildProgram().parseAsync(
        ['transaction', 'start', 'aaa', '--connector-id', '3', '--id-tag', 'TAG'],
        { from: 'user' }
      )
      assert.strictEqual(runAction.mock.callCount(), 1)
      assert.deepStrictEqual(resolveOcppVersionFromProgram.mock.calls[0].arguments[1], ['aaa'])
      const [, , payload] = runAction.mock.calls[0].arguments
      assert.deepStrictEqual(payload.hashIds, ['resolved-hash-id'])
    })
  })

  await describe('stop', async () => {
    await it('should dispatch a 1.6 stop transaction with an integer ID', async () => {
      setVersion(OCPPVersion.VERSION_16)
      await buildProgram().parseAsync(['transaction', 'stop', '--transaction-id', '5'], {
        from: 'user',
      })
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.STOP_TRANSACTION)
      assert.strictEqual(payload.transactionId, 5)
    })

    await it('should dispatch a 2.0.x stop transaction event', async () => {
      await buildProgram().parseAsync(
        ['transaction', 'stop', '--transaction-id', 'abc', '--connector-id', '1'],
        { from: 'user' }
      )
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.TRANSACTION_EVENT)
      assert.strictEqual(payload.transactionId, 'abc')
      assert.strictEqual(payload.connectorId, 1)
      assert.strictEqual(payload.eventType, 'Ended')
    })

    await it('should require a connector ID for 2.0.x', async () => {
      await assert.rejects(
        () =>
          buildProgram().parseAsync(['transaction', 'stop', '--transaction-id', 'abc'], {
            from: 'user',
          }),
        /--connector-id is required for OCPP 2.0.x/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should require a transaction ID', async () => {
      await assert.rejects(
        () => buildProgram().parseAsync(['transaction', 'stop'], { from: 'user' }),
        /--transaction-id is required/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should pass a raw payload through unchanged', async () => {
      await buildProgram().parseAsync(['transaction', 'stop', 'aaa', '-p', '{"x":1}'], {
        from: 'user',
      })
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 0)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.STOP_TRANSACTION)
      assert.strictEqual(rawPayload, '{"x":1}')
      assert.deepStrictEqual(payload, { hashIds: ['aaa'] })
    })
  })
})
