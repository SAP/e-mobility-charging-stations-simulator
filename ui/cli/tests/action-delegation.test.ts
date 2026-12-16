/** @file Unit tests for runAction, handleActionErrors and resolveOcppVersionFromProgram */

import type { RequestPayload, ResponsePayload, UIServerConfigurationSection } from 'ui-common'

import { Command } from 'commander'
import assert from 'node:assert'
import process from 'node:process'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { OCPPVersion, ProcedureName, ResponseStatus, ServerFailureError } from 'ui-common'

import type { ExecuteOptions } from '../src/client/lifecycle.js'
import type { Formatter } from '../src/output/formatter.js'

const executeCommand = mock.fn<(options: ExecuteOptions) => Promise<ResponsePayload>>()
const loadConfig = mock.fn<(...args: unknown[]) => Promise<UIServerConfigurationSection>>()
const createFormatter = mock.fn<(jsonMode: boolean) => Formatter>()
const resolvePayload = mock.fn<(value: string) => Promise<RequestPayload>>()

// Node 22 (CI matrix) ignores mock.module options.exports; namedExports is the only
// option functional on the supported Node matrix (deprecated in the Node 26 types).
/* eslint-disable @typescript-eslint/no-deprecated -- see above */
mock.module('../src/client/lifecycle.js', { namedExports: { executeCommand } })
mock.module('../src/config/loader.js', { namedExports: { loadConfig } })
mock.module('../src/output/formatter.js', { namedExports: { createFormatter } })
mock.module('../src/commands/resolve-payload.js', { namedExports: { resolvePayload } })
/* eslint-enable @typescript-eslint/no-deprecated */

const { handleActionErrors, resolveOcppVersionFromProgram, runAction } =
  await import('../src/commands/action.js')

const formatter = { error: mock.fn(), output: mock.fn() }
const CONFIG = { host: 'localhost', port: 8080 } as UIServerConfigurationSection
const FAILURE_PAYLOAD: ResponsePayload = { status: ResponseStatus.FAILURE }
const station = (hashId: string, ocppVersion?: OCPPVersion) => ({
  stationInfo: { hashId, ocppVersion },
})
const fullHashId = (prefix: string) => `${prefix}${'0'.repeat(96 - prefix.length)}`
const success = () => Promise.resolve({ status: ResponseStatus.SUCCESS })

const stubStations = (chargingStations: ReturnType<typeof station>[]) => {
  loadConfig.mock.mockImplementation(() => Promise.resolve(CONFIG))
  executeCommand.mock.mockImplementation(() =>
    Promise.resolve({ chargingStations, status: ResponseStatus.SUCCESS })
  )
}

await describe('action delegation', async () => {
  let originalExitCode: typeof process.exitCode

  beforeEach(() => {
    executeCommand.mock.resetCalls()
    loadConfig.mock.resetCalls()
    createFormatter.mock.resetCalls()
    resolvePayload.mock.resetCalls()
    formatter.error.mock.resetCalls()
    formatter.output.mock.resetCalls()
    createFormatter.mock.mockImplementation(() => formatter)
    originalExitCode = process.exitCode
    process.exitCode = 0
  })

  afterEach(() => {
    process.exitCode = originalExitCode
  })

  await describe('runAction', async () => {
    await it('should execute the command with the preloaded config and set exit code 0', async () => {
      executeCommand.mock.mockImplementation(success)
      process.exitCode = 1
      const program = new Command().option('--json', 'json').parse(['--json'], { from: 'user' })
      await runAction(program, ProcedureName.STOP_CHARGING_STATION, { foo: 1 }, undefined, CONFIG)
      assert.strictEqual(executeCommand.mock.callCount(), 1)
      const [opts] = executeCommand.mock.calls[0].arguments
      assert.strictEqual(opts.config, CONFIG)
      assert.strictEqual(opts.formatter, formatter)
      assert.strictEqual(opts.procedureName, ProcedureName.STOP_CHARGING_STATION)
      assert.deepStrictEqual(opts.payload, { foo: 1 })
      assert.strictEqual(loadConfig.mock.callCount(), 0)
      assert.strictEqual(createFormatter.mock.calls[0].arguments[0], true)
      assert.strictEqual(process.exitCode, 0)
    })

    await it('should load the config with the program options when none is preloaded', async () => {
      loadConfig.mock.mockImplementation(() => Promise.resolve(CONFIG))
      executeCommand.mock.mockImplementation(success)
      const program = new Command()
        .option('--config <path>', 'config path')
        .option('--server-url <url>', 'server url')
        .parse(['--config', '/cfg', '--server-url', 'http://host:8080'], { from: 'user' })
      await runAction(program, ProcedureName.STOP_CHARGING_STATION, {})
      assert.strictEqual(loadConfig.mock.callCount(), 1)
      assert.deepStrictEqual(loadConfig.mock.calls[0].arguments[0], {
        configPath: '/cfg',
        url: 'http://host:8080',
      })
      assert.strictEqual(executeCommand.mock.callCount(), 1)
      assert.strictEqual(executeCommand.mock.calls[0].arguments[0].config, CONFIG)
      assert.strictEqual(formatter.error.mock.callCount(), 0)
      assert.strictEqual(process.exitCode, 0)
    })

    await it('should let the explicit payload win over the raw payload on conflicting keys', async () => {
      resolvePayload.mock.mockImplementation(() => Promise.resolve({ a: 1, shared: 'raw' }))
      executeCommand.mock.mockImplementation(success)
      await runAction(
        new Command(),
        ProcedureName.STOP_CHARGING_STATION,
        { b: 2, shared: 'explicit' },
        '{"a":1}',
        CONFIG
      )
      const [opts] = executeCommand.mock.calls[0].arguments
      assert.deepStrictEqual(opts.payload, { a: 1, b: 2, shared: 'explicit' })
      assert.strictEqual(resolvePayload.mock.calls[0].arguments[0], '{"a":1}')
    })

    await it('should report the error and set exit code 1 when execution fails', async () => {
      executeCommand.mock.mockImplementation(() => Promise.reject(new Error('boom')))
      await runAction(new Command(), ProcedureName.STOP_CHARGING_STATION, {}, undefined, CONFIG)
      assert.strictEqual(formatter.error.mock.callCount(), 1)
      assert.strictEqual(process.exitCode, 1)
    })

    await it('should output the payload on a server failure', async () => {
      executeCommand.mock.mockImplementation(() =>
        Promise.reject(new ServerFailureError(FAILURE_PAYLOAD))
      )
      await runAction(new Command(), ProcedureName.STOP_CHARGING_STATION, {}, undefined, CONFIG)
      assert.strictEqual(formatter.output.mock.callCount(), 1)
      assert.strictEqual(formatter.output.mock.calls[0].arguments[0], FAILURE_PAYLOAD)
      assert.strictEqual(process.exitCode, 1)
    })

    await it('should resolve short hash IDs via a station-list lookup before executing', async () => {
      const fullHash = fullHashId('abcdef')
      executeCommand.mock.mockImplementation(() =>
        Promise.resolve({
          chargingStations: [station(fullHash, OCPPVersion.VERSION_16)],
          status: ResponseStatus.SUCCESS,
        })
      )
      await runAction(
        new Command(),
        ProcedureName.START_CHARGING_STATION,
        { connectorId: 1, hashIds: ['abcdef'] },
        undefined,
        CONFIG
      )
      assert.strictEqual(executeCommand.mock.callCount(), 2)
      const [lookup, command] = executeCommand.mock.calls.map(call => call.arguments[0])
      assert.strictEqual(lookup.procedureName, ProcedureName.LIST_CHARGING_STATIONS)
      assert.strictEqual(lookup.silent, true)
      assert.strictEqual(lookup.config, CONFIG)
      assert.deepStrictEqual(lookup.payload, {})
      assert.strictEqual(command.procedureName, ProcedureName.START_CHARGING_STATION)
      assert.deepStrictEqual(command.payload, { connectorId: 1, hashIds: [fullHash] })
    })

    await it('should skip the station-list lookup when all hash IDs are full', async () => {
      const fullHash = 'a'.repeat(48)
      executeCommand.mock.mockImplementation(success)
      await runAction(
        new Command(),
        ProcedureName.START_CHARGING_STATION,
        { hashIds: [fullHash] },
        undefined,
        CONFIG
      )
      assert.strictEqual(executeCommand.mock.callCount(), 1)
      assert.deepStrictEqual(executeCommand.mock.calls[0].arguments[0].payload.hashIds, [fullHash])
    })

    await it('should report the error when loading the config fails', async () => {
      loadConfig.mock.mockImplementation(() => Promise.reject(new Error('cfg fail')))
      await runAction(new Command(), ProcedureName.STOP_CHARGING_STATION, {})
      assert.strictEqual(formatter.error.mock.callCount(), 1)
      assert.strictEqual(executeCommand.mock.callCount(), 0)
      assert.strictEqual(process.exitCode, 1)
    })
  })

  await describe('handleActionErrors', async () => {
    await it('should resolve without reporting when the action succeeds', async () => {
      await handleActionErrors(new Command(), () => Promise.resolve())
      assert.strictEqual(formatter.error.mock.callCount(), 0)
      assert.strictEqual(formatter.output.mock.callCount(), 0)
    })

    await it('should output the payload on a server failure', async () => {
      await handleActionErrors(new Command(), () =>
        Promise.reject(new ServerFailureError(FAILURE_PAYLOAD))
      )
      assert.strictEqual(formatter.output.mock.callCount(), 1)
      assert.strictEqual(process.exitCode, 1)
    })

    await it('should report the error on a generic failure', async () => {
      await handleActionErrors(new Command(), () => Promise.reject(new Error('boom')))
      assert.strictEqual(formatter.error.mock.callCount(), 1)
      assert.strictEqual(process.exitCode, 1)
    })
  })

  await describe('resolveOcppVersionFromProgram', async () => {
    await it('should throw when no stations are available', async () => {
      stubStations([])
      await assert.rejects(
        () => resolveOcppVersionFromProgram(new Command(), []),
        /No stations available/
      )
    })

    await it('should throw when targeted stations have mixed versions', async () => {
      stubStations([
        station('a'.repeat(96), OCPPVersion.VERSION_16),
        station('b'.repeat(96), OCPPVersion.VERSION_201),
      ])
      await assert.rejects(
        () => resolveOcppVersionFromProgram(new Command(), []),
        /Cannot determine a common OCPP version/
      )
    })

    await it('should throw when targeted stations have unknown versions', async () => {
      stubStations([station('a'.repeat(96), undefined)])
      await assert.rejects(
        () => resolveOcppVersionFromProgram(new Command(), []),
        /have not reported their OCPP version/
      )
    })

    await it('should resolve the common version and hash IDs', async () => {
      const hashId = 'a'.repeat(96)
      stubStations([station(hashId, OCPPVersion.VERSION_201)])
      const result = await resolveOcppVersionFromProgram(new Command(), [hashId])
      assert.strictEqual(result.ocppVersion, OCPPVersion.VERSION_201)
      assert.deepStrictEqual(result.resolvedHashIds, [hashId])
      assert.strictEqual(result.config, CONFIG)
    })

    await it('should select the version from the targeted stations only', async () => {
      const targeted = 'a'.repeat(96)
      stubStations([
        station(targeted, OCPPVersion.VERSION_16),
        station('b'.repeat(96), OCPPVersion.VERSION_201),
      ])
      const result = await resolveOcppVersionFromProgram(new Command(), [targeted])
      assert.strictEqual(result.ocppVersion, OCPPVersion.VERSION_16)
      assert.deepStrictEqual(result.resolvedHashIds, [targeted])
    })

    await it('should resolve hash-ID prefixes to full hashes', async () => {
      const hashId = fullHashId('abcdef')
      stubStations([station(hashId, OCPPVersion.VERSION_16)])
      const result = await resolveOcppVersionFromProgram(new Command(), ['abcdef'])
      assert.deepStrictEqual(result.resolvedHashIds, [hashId])
    })

    await it('should throw when a hash prefix is ambiguous', async () => {
      stubStations([
        station(`${'a'.repeat(10)}${'x'.repeat(90)}`, OCPPVersion.VERSION_16),
        station(`${'a'.repeat(10)}${'y'.repeat(90)}`, OCPPVersion.VERSION_16),
      ])
      await assert.rejects(
        () => resolveOcppVersionFromProgram(new Command(), ['a'.repeat(10)]),
        /Ambiguous hash prefix/
      )
    })

    await it('should throw when a hash prefix matches no station', async () => {
      stubStations([station('fffffffff'.repeat(10), OCPPVersion.VERSION_16)])
      await assert.rejects(
        () => resolveOcppVersionFromProgram(new Command(), ['zzzz']),
        /No station found matching hash prefix/
      )
    })
  })
})
