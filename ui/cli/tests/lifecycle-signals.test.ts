/** @file Behavioral tests for registerSignalHandlers cleanup and exit codes */

import type { ResponsePayload, UIServerConfigurationSection } from 'ui-common'

import assert from 'node:assert'
import process from 'node:process'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { Protocol, ProtocolVersion, ResponseStatus } from 'ui-common'
import * as realUiCommon from 'ui-common'

import type { ExecuteOptions } from '../src/client/lifecycle.js'

const sendRequest = mock.fn((): Promise<ResponsePayload> =>
  Promise.resolve({ status: ResponseStatus.SUCCESS })
)
const disconnect = mock.fn()
const spinner = { fail: mock.fn(), stop: mock.fn(), text: '' }
const oraMock = mock.fn(() => ({ start: () => spinner }))

interface LifecycleModule {
  executeCommand: (options: ExecuteOptions) => Promise<ResponsePayload>
  registerSignalHandlers: () => void
}

class MockWebSocketClient {
  public connect = mock.fn(() => Promise.resolve())

  public disconnect = disconnect

  public sendRequest = sendRequest

  public url = 'ws://localhost:8080/ui'
}

// Cache-busting query yields a fresh module instance, resetting the module-level
// cleanupInProgress flag so each signal can be tested independently.
const loadLifecycle = async (signal: string): Promise<LifecycleModule> =>
  (await import(`../src/client/lifecycle.js?signal=${signal}`)) as LifecycleModule

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(_resolve => {
    resolve = _resolve
  })
  return { promise, resolve }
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
mock.module('ora', { namedExports: { default: oraMock } })
/* eslint-enable @typescript-eslint/no-deprecated */

const CONFIG: UIServerConfigurationSection = {
  host: 'localhost',
  port: 8080,
  protocol: Protocol.UI,
  version: ProtocolVersion['0.0.1'],
}

const originalIsTTY = process.stderr.isTTY

beforeEach(() => {
  sendRequest.mock.resetCalls()
  disconnect.mock.resetCalls()
  oraMock.mock.resetCalls()
  spinner.stop.mock.resetCalls()
  spinner.fail.mock.resetCalls()
  // Force a TTY so executeCommand creates the spinner and cleanup exercises
  // activeSpinner?.stop(); isTTY is terminal-dependent and must not leak.
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true })
  process.removeAllListeners('SIGINT')
  process.removeAllListeners('SIGTERM')
})

afterEach(() => {
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: originalIsTTY })
  process.removeAllListeners('SIGINT')
  process.removeAllListeners('SIGTERM')
})

await describe('registerSignalHandlers', async () => {
  const startPendingCommand = async (
    executeCommand: (options: ExecuteOptions) => Promise<ResponsePayload>
  ): Promise<void> => {
    const started = deferred<undefined>()
    sendRequest.mock.mockImplementation(() => {
      started.resolve(undefined)
      return new Promise<ResponsePayload>(() => undefined)
    })
    executeCommand({
      config: CONFIG,
      payload: {},
      procedureName: 'heartbeat' as never,
    }).catch(() => undefined)
    await started.promise
  }

  await it('should stop the spinner, disconnect and exit 130 on SIGINT, idempotently', async () => {
    const { executeCommand, registerSignalHandlers } = await loadLifecycle('sigint')
    registerSignalHandlers()
    await startPendingCommand(executeCommand)

    const exit = mock.method(process, 'exit', (_code?: number) => undefined)
    try {
      process.emit('SIGINT')
      assert.strictEqual(exit.mock.callCount(), 1)
      assert.strictEqual(exit.mock.calls[0].arguments[0], 130)
      assert.strictEqual(spinner.stop.mock.callCount(), 1)
      assert.strictEqual(disconnect.mock.callCount(), 1)

      process.emit('SIGINT')
      assert.strictEqual(exit.mock.callCount(), 1)
      assert.strictEqual(spinner.stop.mock.callCount(), 1)
      assert.strictEqual(disconnect.mock.callCount(), 1)
    } finally {
      exit.mock.restore()
    }
  })

  await it('should stop the spinner, disconnect and exit 143 on SIGTERM', async () => {
    const { executeCommand, registerSignalHandlers } = await loadLifecycle('sigterm')
    registerSignalHandlers()
    await startPendingCommand(executeCommand)

    const exit = mock.method(process, 'exit', (_code?: number) => undefined)
    try {
      process.emit('SIGTERM')
      assert.strictEqual(exit.mock.callCount(), 1)
      assert.strictEqual(exit.mock.calls[0].arguments[0], 143)
      assert.strictEqual(spinner.stop.mock.callCount(), 1)
      assert.strictEqual(disconnect.mock.callCount(), 1)
    } finally {
      exit.mock.restore()
    }
  })
})
