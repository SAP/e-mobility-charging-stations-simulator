/** @file Behavioral tests for ocpp command callbacks */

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
  namedExports: {
    handleActionErrors,
    parseInteger,
    resolveOcppVersionFromProgram,
    runAction,
    UNSUPPORTED_OCPP_VERSION_ERROR: 'Unsupported OCPP version',
  },
})
/* eslint-enable @typescript-eslint/no-deprecated */

const { createOcppCommands } = await import('../src/commands/ocpp.js')

const buildProgram = (): Command => {
  const program = new Command()
  program.exitOverride()
  program.addCommand(createOcppCommands(program))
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

await describe('ocpp callbacks', async () => {
  beforeEach(() => {
    runAction.mock.resetCalls()
    resolveOcppVersionFromProgram.mock.resetCalls()
    setVersion(OCPPVersion.VERSION_201)
  })

  await describe('authorize', async () => {
    await it('should dispatch an authorize with a nested ID token for 2.0.x', async () => {
      await buildProgram().parseAsync(['ocpp', 'authorize', '--id-tag', 'TAG'], { from: 'user' })
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 1)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload, config] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.AUTHORIZE)
      assert.strictEqual(config, CONFIG)
      assert.strictEqual(rawPayload, undefined)
      assert.deepStrictEqual(payload.idToken, { idToken: 'TAG', type: 'ISO14443' })
    })

    await it('should dispatch an authorize with a flat ID tag for 1.6', async () => {
      setVersion(OCPPVersion.VERSION_16)
      await buildProgram().parseAsync(['ocpp', 'authorize', '--id-tag', 'TAG'], { from: 'user' })
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, , payload] = runAction.mock.calls[0].arguments
      assert.deepStrictEqual(payload, { idTag: 'TAG' })
    })

    await it('should forward resolved hash IDs to authorize', async () => {
      resolveOcppVersionFromProgram.mock.mockImplementation(() =>
        Promise.resolve({
          config: CONFIG,
          ocppVersion: OCPPVersion.VERSION_201,
          resolvedHashIds: ['resolved-hash-id'],
        })
      )
      await buildProgram().parseAsync(['ocpp', 'authorize', 'aaa', '--id-tag', 'TAG'], {
        from: 'user',
      })
      assert.strictEqual(runAction.mock.callCount(), 1)
      assert.deepStrictEqual(resolveOcppVersionFromProgram.mock.calls[0].arguments[1], ['aaa'])
      const [, , payload] = runAction.mock.calls[0].arguments
      assert.deepStrictEqual(payload.hashIds, ['resolved-hash-id'])
    })

    await it('should require an ID tag', async () => {
      await assert.rejects(
        () => buildProgram().parseAsync(['ocpp', 'authorize'], { from: 'user' }),
        /--id-tag is required/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should pass a raw payload through unchanged', async () => {
      await buildProgram().parseAsync(['ocpp', 'authorize', 'aaa', '-p', '{"x":1}'], {
        from: 'user',
      })
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 0)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.AUTHORIZE)
      assert.strictEqual(rawPayload, '{"x":1}')
      assert.deepStrictEqual(payload, { hashIds: ['aaa'] })
    })
  })

  await describe('data-transfer', async () => {
    await it('should build the payload from the option flags', async () => {
      await buildProgram().parseAsync(
        ['ocpp', 'data-transfer', '--vendor-id', 'V', '--data', 'D', '--message-id', 'M'],
        { from: 'user' }
      )
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.DATA_TRANSFER)
      assert.deepStrictEqual(payload, { data: 'D', messageId: 'M', vendorId: 'V' })
    })
  })

  await describe('meter-values', async () => {
    await it('should dispatch a 1.6 meter value with a connector ID', async () => {
      setVersion(OCPPVersion.VERSION_16)
      await buildProgram().parseAsync(['ocpp', 'meter-values', '--connector-id', '3'], {
        from: 'user',
      })
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.METER_VALUES)
      assert.deepStrictEqual(payload, { connectorId: 3 })
    })

    await it('should dispatch a 2.0.x meter value with an EVSE ID', async () => {
      await buildProgram().parseAsync(['ocpp', 'meter-values', '--evse-id', '2'], { from: 'user' })
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.METER_VALUES)
      assert.deepStrictEqual(payload, { evseId: 2 })
    })

    await it('should require an EVSE ID for 2.0.x', async () => {
      await assert.rejects(
        () =>
          buildProgram().parseAsync(['ocpp', 'meter-values', '--connector-id', '3'], {
            from: 'user',
          }),
        /--evse-id is required for OCPP 2.0.x/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should require a connector ID for 1.6', async () => {
      setVersion(OCPPVersion.VERSION_16)
      await assert.rejects(
        () =>
          buildProgram().parseAsync(['ocpp', 'meter-values', '--evse-id', '2'], { from: 'user' }),
        /--connector-id is required for OCPP 1.6/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should require a connector or EVSE ID', async () => {
      await assert.rejects(
        () => buildProgram().parseAsync(['ocpp', 'meter-values'], { from: 'user' }),
        /--connector-id or --evse-id is required/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should pass a raw payload through unchanged', async () => {
      await buildProgram().parseAsync(['ocpp', 'meter-values', 'aaa', '-p', '{"x":1}'], {
        from: 'user',
      })
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 0)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.METER_VALUES)
      assert.strictEqual(rawPayload, '{"x":1}')
      assert.deepStrictEqual(payload, { hashIds: ['aaa'] })
    })
  })

  await describe('status-notification', async () => {
    await it('should dispatch a 2.0.x status notification', async () => {
      await buildProgram().parseAsync(
        [
          'ocpp',
          'status-notification',
          '--connector-id',
          '1',
          '--status',
          'Available',
          '--evse-id',
          '7',
        ],
        { from: 'user' }
      )
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload, config] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.STATUS_NOTIFICATION)
      assert.strictEqual(config, CONFIG)
      assert.strictEqual(rawPayload, undefined)
      assert.strictEqual(payload.connectorId, 1)
      assert.strictEqual(payload.connectorStatus, 'Available')
      assert.strictEqual(payload.evseId, 7)
    })

    await it('should require a status', async () => {
      await assert.rejects(
        () =>
          buildProgram().parseAsync(['ocpp', 'status-notification', '--connector-id', '1'], {
            from: 'user',
          }),
        /--status is required/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should require an error code for 1.6', async () => {
      setVersion(OCPPVersion.VERSION_16)
      await assert.rejects(
        () =>
          buildProgram().parseAsync(
            ['ocpp', 'status-notification', '--connector-id', '1', '--status', 'Available'],
            { from: 'user' }
          ),
        /--error-code is required for OCPP 1.6/
      )
      assert.strictEqual(runAction.mock.callCount(), 0)
    })

    await it('should dispatch a 1.6 status notification with an error code', async () => {
      setVersion(OCPPVersion.VERSION_16)
      await buildProgram().parseAsync(
        [
          'ocpp',
          'status-notification',
          '--connector-id',
          '1',
          '--status',
          'Available',
          '--error-code',
          'NoError',
        ],
        { from: 'user' }
      )
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.STATUS_NOTIFICATION)
      assert.strictEqual(payload.connectorId, 1)
      assert.strictEqual(payload.status, 'Available')
      assert.strictEqual(payload.errorCode, 'NoError')
    })

    await it('should pass a raw payload through unchanged', async () => {
      await buildProgram().parseAsync(['ocpp', 'status-notification', 'aaa', '-p', '{"x":1}'], {
        from: 'user',
      })
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 0)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.STATUS_NOTIFICATION)
      assert.strictEqual(rawPayload, '{"x":1}')
      assert.deepStrictEqual(payload, { hashIds: ['aaa'] })
    })
  })

  await describe('simple commands', async () => {
    await it('should dispatch a heartbeat with an empty payload', async () => {
      await buildProgram().parseAsync(['ocpp', 'heartbeat'], { from: 'user' })
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.HEARTBEAT)
      assert.deepStrictEqual(payload, {})
    })

    await it('should pass a raw payload through for transaction-event', async () => {
      await buildProgram().parseAsync(['ocpp', 'transaction-event', 'aaa', '-p', '{"x":1}'], {
        from: 'user',
      })
      assert.strictEqual(resolveOcppVersionFromProgram.mock.callCount(), 0)
      assert.strictEqual(runAction.mock.callCount(), 1)
      const [, procedureName, payload, rawPayload] = runAction.mock.calls[0].arguments
      assert.strictEqual(procedureName, ProcedureName.TRANSACTION_EVENT)
      assert.strictEqual(rawPayload, '{"x":1}')
      assert.deepStrictEqual(payload, { hashIds: ['aaa'] })
    })
  })
})
