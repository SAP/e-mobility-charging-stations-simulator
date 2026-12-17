/** @file Behavioral tests for executeCommand connect, send and spinner branches */

import type { ResponsePayload, UIServerConfigurationSection } from 'ui-common'

import assert from 'node:assert'
import process from 'node:process'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { ProcedureName, Protocol, ProtocolVersion, ResponseStatus } from 'ui-common'
import * as realUiCommon from 'ui-common'

const connect = mock.fn(() => Promise.resolve())
const sendRequest = mock.fn((): Promise<ResponsePayload> =>
  Promise.resolve({ status: ResponseStatus.SUCCESS })
)
const disconnect = mock.fn()
const spinner = { fail: mock.fn(), stop: mock.fn(), text: '' }
const oraMock = mock.fn((_options?: { stream: unknown }) => ({ start: () => spinner }))

class MockWebSocketClient {
  public connect = connect

  public disconnect = disconnect

  public sendRequest = sendRequest

  public url = 'ws://localhost:8080/ui'
}

/* eslint-disable @typescript-eslint/no-deprecated -- see action-delegation.test.ts */
mock.module('ui-common', {
  namedExports: {
    ConnectionError: realUiCommon.ConnectionError,
    createWsAdapter: () => ({}),
    UI_WEBSOCKET_REQUEST_TIMEOUT_MS: realUiCommon.UI_WEBSOCKET_REQUEST_TIMEOUT_MS,
    WebSocketClient: MockWebSocketClient,
  },
})
mock.module('ora', { defaultExport: oraMock })
/* eslint-enable @typescript-eslint/no-deprecated */

const { executeCommand } = await import('../src/client/lifecycle.js')

const CONFIG: UIServerConfigurationSection = {
  host: 'localhost',
  port: 8080,
  protocol: Protocol.UI,
  version: ProtocolVersion['0.0.1'],
}

const originalIsTTY = process.stderr.isTTY

beforeEach(() => {
  connect.mock.resetCalls()
  connect.mock.mockImplementation(() => Promise.resolve())
  sendRequest.mock.resetCalls()
  sendRequest.mock.mockImplementation((): Promise<ResponsePayload> =>
    Promise.resolve({ status: ResponseStatus.SUCCESS })
  )
  disconnect.mock.resetCalls()
  oraMock.mock.resetCalls()
  spinner.stop.mock.resetCalls()
  spinner.fail.mock.resetCalls()
  spinner.text = ''
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: false })
})

afterEach(() => {
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: originalIsTTY })
})

await describe('executeCommand', async () => {
  await it('should resolve the response and return it on connect success', async () => {
    const output = mock.fn()
    const result = await executeCommand({
      config: CONFIG,
      formatter: { error: mock.fn(), output },
      payload: {},
      procedureName: ProcedureName.LIST_CHARGING_STATIONS,
    })
    assert.deepStrictEqual(result, { status: ResponseStatus.SUCCESS })
    assert.strictEqual(sendRequest.mock.callCount(), 1)
    assert.strictEqual(disconnect.mock.callCount(), 1)
    assert.strictEqual(output.mock.callCount(), 1)
  })

  await it('should reject with ConnectionError when connect times out', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    connect.mock.mockImplementation(() => new Promise<void>(() => undefined))
    const command = executeCommand({
      config: CONFIG,
      payload: {},
      procedureName: ProcedureName.HEARTBEAT,
      timeoutMs: 15,
    })
    t.mock.timers.tick(15)
    try {
      await assert.rejects(
        command,
        (error: Error) => error.name === 'ConnectionError' && error.message.includes('timed out')
      )
    } finally {
      t.mock.timers.reset()
    }
    assert.strictEqual(disconnect.mock.callCount(), 1)
  })

  await it('should not produce an unhandled rejection when connect rejects after the timeout wins', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let rejectLater: (error: Error) => void = () => undefined
    connect.mock.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectLater = reject
        })
    )
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown): void => {
      unhandled.push(error)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const command = executeCommand({
        config: CONFIG,
        payload: {},
        procedureName: ProcedureName.HEARTBEAT,
        timeoutMs: 15,
      })
      t.mock.timers.tick(15)
      await assert.rejects(command, /timed out/)
      rejectLater(new Error('late'))
      // Yield to the event loop so a late unhandled rejection would be emitted;
      // setImmediate is event-loop based, not wall-clock.
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', onUnhandled)
      t.mock.timers.reset()
    }
    assert.deepStrictEqual(unhandled, [])
  })

  await it('should reject and disconnect when sendRequest fails', async () => {
    sendRequest.mock.mockImplementation(() => Promise.reject(new Error('boom')))
    await assert.rejects(
      executeCommand({
        config: CONFIG,
        payload: {},
        procedureName: ProcedureName.HEARTBEAT,
      }),
      /boom/
    )
    assert.strictEqual(disconnect.mock.callCount(), 1)
  })

  await it('should start the spinner, update its text and stop it when stderr is a TTY', async () => {
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true })
    const result = await executeCommand({
      config: CONFIG,
      payload: {},
      procedureName: ProcedureName.HEARTBEAT,
    })
    assert.strictEqual(result.status, ResponseStatus.SUCCESS)
    assert.strictEqual(oraMock.mock.callCount(), 1)
    assert.deepStrictEqual(oraMock.mock.calls[0].arguments[0], { stream: process.stderr })
    assert.strictEqual(spinner.text, 'Sending heartbeat...')
    assert.strictEqual(spinner.stop.mock.callCount(), 1)
  })

  await it('should fail the spinner when sendRequest fails on a TTY', async () => {
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true })
    sendRequest.mock.mockImplementation(() => Promise.reject(new Error('boom')))
    await assert.rejects(
      executeCommand({
        config: CONFIG,
        payload: {},
        procedureName: ProcedureName.HEARTBEAT,
      }),
      /boom/
    )
    assert.strictEqual(spinner.fail.mock.callCount(), 1)
    assert.strictEqual(spinner.stop.mock.callCount(), 0)
  })

  await it('should not create a spinner when silent is true', async () => {
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true })
    await executeCommand({
      config: CONFIG,
      payload: {},
      procedureName: ProcedureName.HEARTBEAT,
      silent: true,
    })
    assert.strictEqual(oraMock.mock.callCount(), 0)
  })

  await it('should not create a spinner when stderr is not a TTY', async () => {
    await executeCommand({
      config: CONFIG,
      payload: {},
      procedureName: ProcedureName.HEARTBEAT,
    })
    assert.strictEqual(oraMock.mock.callCount(), 0)
  })

  await it('should reject when the connection consumes the entire timeout budget', async () => {
    let calls = 0
    const now = mock.method(Date, 'now', () => {
      calls += 1
      return calls === 1 ? 1000 : 7000
    })
    try {
      await assert.rejects(
        executeCommand({
          config: CONFIG,
          payload: {},
          procedureName: ProcedureName.HEARTBEAT,
          timeoutMs: 5000,
        }),
        /consumed entire timeout budget/
      )
    } finally {
      now.mock.restore()
    }
    assert.strictEqual(disconnect.mock.callCount(), 1)
  })
})
