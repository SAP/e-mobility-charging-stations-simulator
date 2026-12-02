/**
 * @file Tests for UIMCPServer
 * @description Unit tests for MCP-based UI server transport and Promise bridge
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { StatusCodes } from 'http-status-codes'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, it, type mock } from 'node:test'
import { fileURLToPath } from 'node:url'

import type {
  ProtocolResponse,
  RequestPayload,
  ResponsePayload,
  TemplateStatistics,
  UIServerConfiguration,
} from '../../../src/types/index.js'

import {
  mcpToolSchemas,
  ocppSchemaMapping,
} from '../../../src/charging-station/ui-server/mcp/index.js'
import { AbstractUIService } from '../../../src/charging-station/ui-server/ui-services/AbstractUIService.js'
import { UIMCPServer } from '../../../src/charging-station/ui-server/UIMCPServer.js'
import {
  DEFAULT_MAX_PAYLOAD_SIZE_BYTES,
  PayloadTooLargeError,
} from '../../../src/charging-station/ui-server/UIServerSecurity.js'
import {
  ApplicationProtocol,
  AuthenticationType,
  OCPPVersion,
  ProcedureName,
  ResponseStatus,
} from '../../../src/types/index.js'
import { logger } from '../../../src/utils/index.js'
import {
  createLoggerMocks,
  standardCleanup,
  withMockTimers,
} from '../../helpers/TestLifecycleHelpers.js'
import { TEST_HASH_ID, TEST_HASH_ID_2, TEST_UUID, TEST_UUID_2 } from './UIServerTestConstants.js'
import {
  awaitFinish,
  createMockBootstrap,
  createMockChargingStationDataWithVersion,
  createMockIncomingMessage,
  createMockUIServerConfiguration,
  createMockUIServerConfigurationWithAuth,
  drainResponses,
  extractGaugeValue,
  MockServerResponse,
} from './UIServerTestUtils.js'

const TEST_TIMEOUT_MS = 30_000

class TestableUIMCPServer extends UIMCPServer {
  public constructor (config: UIServerConfiguration) {
    super(config, createMockBootstrap())
  }

  public callCheckVersionCompatibility (
    hashIds: string[] | undefined,
    ocpp16Payload: Record<string, unknown> | undefined,
    ocpp20Payload: Record<string, unknown> | undefined,
    procedureName: ProcedureName
  ): CallToolResult | undefined {
    return (
      Reflect.get(this, 'checkVersionCompatibility') as (
        hashIds: string[] | undefined,
        ocpp16Payload: Record<string, unknown> | undefined,
        ocpp20Payload: Record<string, unknown> | undefined,
        procedureName: ProcedureName
      ) => CallToolResult | undefined
    ).call(this, hashIds, ocpp16Payload, ocpp20Payload, procedureName)
  }

  public callInvokeProcedure (
    procedureName: ProcedureName,
    input: RequestPayload,
    service?: { requestHandler: (request: unknown) => Promise<ProtocolResponse | undefined> }
  ): Promise<CallToolResult> {
    return (
      Reflect.get(this, 'invokeProcedure') as (
        procedureName: ProcedureName,
        input: RequestPayload,
        service:
          | undefined
          | { requestHandler: (request: unknown) => Promise<ProtocolResponse | undefined> }
      ) => Promise<CallToolResult>
    ).call(this, procedureName, input, service)
  }

  public callLoadOcppSchemas (): Map<string, { ocpp16?: unknown; ocpp20?: unknown }> {
    return (
      Reflect.get(this, 'loadOcppSchemas') as () => Map<
        string,
        { ocpp16?: unknown; ocpp20?: unknown }
      >
    ).call(this)
  }

  public callReadRequestBody (req: IncomingMessage): Promise<unknown> {
    return (
      Reflect.get(this, 'readRequestBody') as (req: IncomingMessage) => Promise<unknown>
    ).call(this, req)
  }

  public callSendErrorResponse (
    req: IncomingMessage,
    res: ServerResponse,
    statusCode: StatusCodes,
    headers?: Readonly<Record<string, string>>
  ): void {
    ;(
      Reflect.get(this, 'sendErrorResponse') as (
        req: IncomingMessage,
        res: ServerResponse,
        statusCode: StatusCodes,
        headers?: Readonly<Record<string, string>>
      ) => void
    ).call(this, req, res, statusCode, headers)
  }

  public emitRequest (req: IncomingMessage, res: MockServerResponse): void {
    const httpServer = Reflect.get(this, 'httpServer') as {
      emit: (eventName: string, req: IncomingMessage, res: MockServerResponse) => boolean
    }
    httpServer.emit('request', req, res)
  }

  public getPendingMcpRequest (uuid: string):
    | undefined
    | {
      reject: (error: Error) => void
      resolve: (payload: ResponsePayload) => void
      timeout: ReturnType<typeof setTimeout>
    } {
    return (
      Reflect.get(this, 'pendingMcpRequests') as Map<
        string,
        {
          reject: (error: Error) => void
          resolve: (payload: ResponsePayload) => void
          timeout: ReturnType<typeof setTimeout>
        }
      >
    ).get(uuid)
  }

  public getPendingMcpRequestsMap (): Map<
    string,
    {
      reject: (error: Error) => void
      resolve: (payload: ResponsePayload) => void
      timeout: ReturnType<typeof setTimeout>
    }
  > {
    return Reflect.get(this, 'pendingMcpRequests')
  }

  public getPendingMcpRequestsSize (): number {
    return (Reflect.get(this, 'pendingMcpRequests') as Map<string, unknown>).size
  }

  public mockListen (t: { mock: { method: typeof mock.method } }): void {
    const httpServer = Reflect.get(this, 'httpServer') as object
    t.mock.method(httpServer as never, 'listen' as never, ((): unknown => httpServer) as never)
  }

  protected override getSchemaBaseDir (): string {
    return join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      'src',
      'assets',
      'json-schemas',
      'ocpp'
    )
  }
}

const createMcpServerConfig = () =>
  createMockUIServerConfiguration({ type: ApplicationProtocol.MCP })

const createMcpMetricsConfig = (
  overrides: Partial<UIServerConfiguration> = {}
): UIServerConfiguration =>
  createMockUIServerConfiguration({
    metrics: { enabled: true },
    options: { host: '127.0.0.1', port: 0 },
    type: ApplicationProtocol.MCP,
    ...overrides,
  })

const buildMcpMetricsRequest = (
  overrides: Parameters<typeof createMockIncomingMessage>[0] = {}
): IncomingMessage =>
  createMockIncomingMessage({
    complete: true,
    headers: { host: 'localhost' },
    method: 'GET',
    socket: { encrypted: false, remoteAddress: '127.0.0.1' },
    url: '/metrics',
    ...overrides,
  })

const enrichBootstrapForMetrics = (server: TestableUIMCPServer, version = '4.9.0'): void => {
  const bootstrap = server.getBootstrap()
  const templateStats: TemplateStatistics = {
    added: 1,
    configured: 5,
    indexes: new Set([0]),
    provisioned: 2,
    started: 1,
  }
  Reflect.set(bootstrap, 'getState', () => ({
    configuration: undefined,
    started: true,
    templateStatistics: new Map<string, TemplateStatistics>([['test-template', templateStats]]),
    version,
  }))
}

/**
 * Assert that a CallToolResult is an error containing the expected substring.
 * @param result - MCP tool result to validate
 * @param expectedSubstring - Text expected in the error message
 */
const assertToolError = (result: CallToolResult, expectedSubstring: string): void => {
  assert.strictEqual(result.isError, true)
  const text = result.content[0]
  assert.ok('text' in text)
  assert.ok(text.text.includes(expectedSubstring))
}

await describe('UIMCPServer', async () => {
  let server: TestableUIMCPServer

  beforeEach(() => {
    server = new TestableUIMCPServer(createMcpServerConfig())
  })

  afterEach(() => {
    standardCleanup()
  })

  await describe('Construction and type', async () => {
    await it('should have uiServerType of UI MCP Server', () => {
      assert.strictEqual(Reflect.get(server, 'uiServerType'), 'UI MCP Server')
    })

    await it('should create HTTP server', () => {
      assert.notStrictEqual(Reflect.get(server, 'httpServer'), undefined)
    })
  })

  await describe('request access gate', async () => {
    await it('should signal Connection: close after denial', t => {
      const gatedServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          options: { host: 'localhost', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )
      const httpServer = Reflect.get(gatedServer, 'httpServer') as {
        emit: (eventName: string, req: IncomingMessage, res: MockServerResponse) => boolean
        listen: (...args: unknown[]) => unknown
        removeAllListeners: () => void
      }
      t.mock.method(httpServer, 'listen', () => httpServer)
      const req = createMockIncomingMessage({
        complete: true,
        headers: { host: 'attacker.test' },
        socket: { encrypted: false, remoteAddress: '127.0.0.1' },
        url: '/mcp',
      })
      const res = new MockServerResponse()

      try {
        gatedServer.start()
        httpServer.emit('request', req, res)
      } finally {
        httpServer.removeAllListeners()
        gatedServer.stop()
      }

      assert.strictEqual(res.statusCode, 403)
      assert.strictEqual(res.ended, true)
      assert.strictEqual(res.headers.Connection, 'close')
    })

    await it('should signal Connection: close after auth denial', t => {
      const gatedServer = new TestableUIMCPServer(
        createMockUIServerConfigurationWithAuth({
          options: { host: 'localhost', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )
      const httpServer = Reflect.get(gatedServer, 'httpServer') as {
        emit: (eventName: string, req: IncomingMessage, res: MockServerResponse) => boolean
        listen: (...args: unknown[]) => unknown
        removeAllListeners: () => void
      }
      t.mock.method(httpServer, 'listen', () => httpServer)
      const req = createMockIncomingMessage({
        complete: true,
        headers: { host: 'localhost' },
        socket: { encrypted: false, remoteAddress: '127.0.0.1' },
        url: '/mcp',
      })
      const res = new MockServerResponse()

      try {
        gatedServer.start()
        httpServer.emit('request', req, res)
      } finally {
        httpServer.removeAllListeners()
        gatedServer.stop()
      }

      assert.strictEqual(res.statusCode, 401)
      assert.strictEqual(res.headers['WWW-Authenticate'], 'Basic realm=users')
      assert.strictEqual(res.headers.Connection, 'close')
      assert.strictEqual(res.ended, true)
    })

    await it('should advertise allowed methods on 405 Method Not Allowed responses', () => {
      const gatedServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          options: { host: 'localhost', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )
      const res = new MockServerResponse()

      gatedServer.callSendErrorResponse(
        createMockIncomingMessage({
          socket: { encrypted: false, remoteAddress: '127.0.0.1' },
        }),
        res as unknown as ServerResponse,
        StatusCodes.METHOD_NOT_ALLOWED,
        { Allow: 'GET, POST, DELETE' }
      )

      assert.strictEqual(res.statusCode, 405)
      assert.strictEqual(res.headers.Allow, 'GET, POST, DELETE')
      assert.strictEqual(res.ended, true)
    })

    await it('should warn at startup when bound to wildcard host with empty allowedHosts', t => {
      const { warnMock } = createLoggerMocks(t, logger)

      const wildcardServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          accessPolicy: {
            allowedHosts: [],
            allowedOrigins: [],
            allowLoopbackProxy: false,
            requireTlsForNonLoopback: true,
            trustedProxies: [],
          },
          options: { host: '0.0.0.0', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )

      assert.strictEqual(warnMock.mock.calls.length, 1)
      assert.match(
        warnMock.mock.calls[0].arguments[0] as string,
        /wildcard host '0\.0\.0\.0' with no accessPolicy\.allowedHosts/
      )
      wildcardServer.stop()
    })

    await it('should warn at startup when bound to non-loopback host with no trusted proxies', t => {
      const { warnMock } = createLoggerMocks(t, logger)

      const exposedServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          accessPolicy: {
            allowedHosts: ['gateway.example.com'],
            allowedOrigins: [],
            allowLoopbackProxy: false,
            requireTlsForNonLoopback: true,
            trustedProxies: [],
          },
          options: { host: '203.0.113.10', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )

      assert.strictEqual(warnMock.mock.calls.length, 1)
      assert.match(
        warnMock.mock.calls[0].arguments[0] as string,
        /non-loopback host '203\.0\.113\.10' with requireTlsForNonLoopback=true and no accessPolicy\.trustedProxies/
      )
      exposedServer.stop()
    })

    await it('should not warn at startup when bound to a loopback host', t => {
      const { warnMock } = createLoggerMocks(t, logger)

      const loopbackServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          options: { host: 'localhost', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )

      assert.strictEqual(warnMock.mock.calls.length, 0)
      loopbackServer.stop()
    })

    await it('should log rate-limit denials at warn level', t => {
      const { warnMock } = createLoggerMocks(t, logger)
      const gatedServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          options: { host: 'localhost', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )
      ;(gatedServer as unknown as { rateLimiter: () => boolean }).rateLimiter = () => false
      const httpServer = Reflect.get(gatedServer, 'httpServer') as {
        emit: (eventName: string, req: IncomingMessage, res: MockServerResponse) => boolean
        listen: (...args: unknown[]) => unknown
        removeAllListeners: () => void
      }
      t.mock.method(httpServer, 'listen', () => httpServer)
      const req = createMockIncomingMessage({
        complete: true,
        headers: { host: 'localhost' },
        socket: { encrypted: false, remoteAddress: '127.0.0.1' },
        url: '/mcp',
      })
      const res = new MockServerResponse()

      try {
        gatedServer.start()
        httpServer.emit('request', req, res)
      } finally {
        httpServer.removeAllListeners()
        gatedServer.stop()
      }

      assert.strictEqual(res.statusCode, 429)
      assert.strictEqual(warnMock.mock.calls.length, 1)
      assert.match(
        warnMock.mock.calls[0].arguments[0] as string,
        /UI rate limit exceeded for client '127\.0\.0\.1'/
      )
    })
  })

  await describe('Tool schema registration', async () => {
    await it('should have a tool schema for every ProcedureName', () => {
      assert.strictEqual(mcpToolSchemas.size, Object.keys(ProcedureName).length)
    })

    await it('should have an OCPP schema mapping for every broadcast channel OCPP command', () => {
      const broadcastMapping = Reflect.get(
        AbstractUIService,
        'ProcedureNameToBroadCastChannelProcedureNameMapping'
      ) as Map<ProcedureName, unknown>
      for (const procedureName of broadcastMapping.keys()) {
        const toolSchema = mcpToolSchemas.get(procedureName)
        assert.ok(
          toolSchema != null,
          `Missing MCP tool schema for broadcast command '${procedureName}'`
        )
        const schema = ocppSchemaMapping.get(procedureName)
        if (
          'ocpp16Payload' in toolSchema.inputSchema.shape ||
          'ocpp20Payload' in toolSchema.inputSchema.shape
        ) {
          assert.ok(
            schema != null,
            `Missing OCPP schema mapping for OCPP command '${procedureName}'`
          )
        }
      }
    })

    await it('should have ocpp16 or ocpp20 schema file reference for every mapped command', () => {
      for (const [procedureName, mapping] of ocppSchemaMapping) {
        assert.ok(
          mapping.ocpp16 != null || mapping.ocpp20 != null,
          `OCPP schema mapping for '${procedureName}' has neither ocpp16 nor ocpp20 schema`
        )
      }
    })
  })

  await describe('hasResponseHandler override', async () => {
    await it('should return false when no handler registered', () => {
      assert.strictEqual(server.hasResponseHandler(TEST_UUID), false)
    })

    await it('should return true when response handler registered via base class', () => {
      // eslint-disable-next-line @typescript-eslint/dot-notation
      server['responseHandlers'].set(TEST_UUID, {} as never)
      assert.strictEqual(server.hasResponseHandler(TEST_UUID), true)
      // eslint-disable-next-line @typescript-eslint/dot-notation
      server['responseHandlers'].delete(TEST_UUID)
    })

    await it('should return true when uuid is in pendingMcpRequests', () => {
      const timeout = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const pendingMap = server.getPendingMcpRequestsMap()
      pendingMap.set(TEST_UUID, {
        reject: (_error: Error) => undefined,
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout,
      })

      assert.strictEqual(server.hasResponseHandler(TEST_UUID), true)

      clearTimeout(timeout)
      pendingMap.delete(TEST_UUID)
    })
  })

  await describe('sendResponse Promise bridge', async () => {
    await it('should resolve pending Promise when sendResponse called with matching UUID', () => {
      let resolvedPayload: ResponsePayload | undefined
      const timeout = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const pendingMap = server.getPendingMcpRequestsMap()
      pendingMap.set(TEST_UUID, {
        reject: (_error: Error) => undefined,
        resolve: (payload: ResponsePayload) => {
          resolvedPayload = payload
        },
        timeout,
      })

      const expectedPayload: ResponsePayload = { status: ResponseStatus.SUCCESS }
      server.sendResponse([TEST_UUID, expectedPayload])

      assert.ok(resolvedPayload != null, 'resolvedPayload should be defined')
      assert.deepStrictEqual(resolvedPayload, expectedPayload)
    })

    await it('should clear timeout when resolving pending request', t => {
      const clearTimeoutMock = t.mock.method(globalThis, 'clearTimeout')

      const timeout = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const pendingMap = server.getPendingMcpRequestsMap()
      pendingMap.set(TEST_UUID, {
        reject: (_error: Error) => undefined,
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout,
      })

      server.sendResponse([TEST_UUID, { status: ResponseStatus.SUCCESS }])

      assert.ok(clearTimeoutMock.mock.calls.length > 0)
    })

    await it('should delete pending entry after resolve', () => {
      const timeout = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const pendingMap = server.getPendingMcpRequestsMap()
      pendingMap.set(TEST_UUID, {
        reject: (_error: Error) => undefined,
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout,
      })

      assert.strictEqual(server.getPendingMcpRequestsSize(), 1)

      server.sendResponse([TEST_UUID, { status: ResponseStatus.SUCCESS }])

      assert.strictEqual(server.getPendingMcpRequestsSize(), 0)
    })

    await it('should log error when sendResponse called for unknown UUID', t => {
      const { errorMock } = createLoggerMocks(t, logger)

      server.sendResponse([TEST_UUID, { status: ResponseStatus.SUCCESS }])

      assert.strictEqual(errorMock.mock.calls.length, 1)
    })
  })

  await describe('sendRequest warning', async () => {
    await it('should log warning when sendRequest is called in stateless mode', t => {
      const { warnMock } = createLoggerMocks(t, logger)

      server.sendRequest([TEST_UUID, ProcedureName.LIST_CHARGING_STATIONS, {}])

      assert.strictEqual(warnMock.mock.calls.length, 1)
    })
  })

  await describe('stop cleanup', async () => {
    await it('should reject all pending requests on stop', () => {
      const rejectedErrors: Error[] = []
      const timeout1 = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const timeout2 = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const pendingMap = server.getPendingMcpRequestsMap()

      pendingMap.set(TEST_UUID, {
        reject: (error: Error) => {
          rejectedErrors.push(error)
        },
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout: timeout1,
      })
      pendingMap.set(TEST_UUID_2, {
        reject: (error: Error) => {
          rejectedErrors.push(error)
        },
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout: timeout2,
      })

      assert.strictEqual(server.getPendingMcpRequestsSize(), 2)

      server.stop()

      assert.strictEqual(rejectedErrors.length, 2)
      assert.ok(rejectedErrors[0] instanceof Error)
      assert.ok(rejectedErrors[1] instanceof Error)
      assert.strictEqual(rejectedErrors[0].message, 'Server stopping')
      assert.strictEqual(rejectedErrors[1].message, 'Server stopping')
    })

    await it('should clear all timeouts on stop', t => {
      const clearTimeoutMock = t.mock.method(globalThis, 'clearTimeout')

      const timeout1 = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const timeout2 = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const pendingMap = server.getPendingMcpRequestsMap()

      pendingMap.set(TEST_UUID, {
        reject: (_error: Error) => undefined,
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout: timeout1,
      })
      pendingMap.set(TEST_UUID_2, {
        reject: (_error: Error) => undefined,
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout: timeout2,
      })

      server.stop()

      assert.ok(clearTimeoutMock.mock.calls.length >= 2)
    })

    await it('should clear pending map on stop', () => {
      const timeout = setTimeout(() => undefined, TEST_TIMEOUT_MS)
      const pendingMap = server.getPendingMcpRequestsMap()

      pendingMap.set(TEST_UUID, {
        reject: (_error: Error) => undefined,
        resolve: (_payload?: ResponsePayload) => undefined,
        timeout,
      })

      assert.strictEqual(server.getPendingMcpRequestsSize(), 1)

      server.stop()

      assert.strictEqual(server.getPendingMcpRequestsSize(), 0)
    })
  })

  await describe('invokeProcedure', async () => {
    await it('should return error response when service is null', async () => {
      const result = await server.callInvokeProcedure(
        ProcedureName.LIST_CHARGING_STATIONS,
        {},
        undefined
      )

      assertToolError(result, 'UI service not available')
    })

    await it('should return error response when both ocpp16Payload and ocpp20Payload are provided', async () => {
      const mockService = {
        requestHandler: async () => Promise.resolve(undefined),
      }
      const input = {
        ocpp16Payload: { idTag: 'TAG1' },
        ocpp20Payload: { idToken: {} },
      } as unknown as RequestPayload

      const result = await server.callInvokeProcedure(ProcedureName.AUTHORIZE, input, mockService)

      assertToolError(result, 'Cannot provide both')
    })

    await it('should return error response when version compatibility check fails', async () => {
      // Arrange - station is OCPP 2.0, but sending ocpp16Payload
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_20)
      )
      const mockService = {
        requestHandler: async () => Promise.resolve(undefined),
      }
      const input = {
        hashIds: [TEST_HASH_ID],
        ocpp16Payload: { idTag: 'TAG1' },
      } as unknown as RequestPayload

      // Act
      const result = await server.callInvokeProcedure(ProcedureName.AUTHORIZE, input, mockService)

      // Assert
      assertToolError(result, TEST_HASH_ID)
    })

    await it('should resolve with direct response when service returns immediately', async () => {
      const directPayload: ResponsePayload = {
        hashIdsSucceeded: ['station-1'],
        status: ResponseStatus.SUCCESS,
      }
      const mockService = {
        requestHandler: (request: unknown) => {
          const [uuid] = request as [string, string, unknown]
          return Promise.resolve([uuid, directPayload] as ProtocolResponse)
        },
      }

      const result = await server.callInvokeProcedure(
        ProcedureName.LIST_CHARGING_STATIONS,
        {},
        mockService
      )

      assert.strictEqual(result.isError, undefined)
      const text = result.content[0]
      assert.ok('text' in text)
      const parsed = JSON.parse(text.text) as ResponsePayload
      assert.strictEqual(parsed.status, ResponseStatus.SUCCESS)
      assert.deepStrictEqual(parsed.hashIdsSucceeded, ['station-1'])
    })

    await it('should serialize Map values as objects in tool responses', async () => {
      const templateStatistics = new Map<string, TemplateStatistics>([
        [
          'test-template',
          { added: 2, configured: 2, indexes: new Set([1, 2]), provisioned: 0, started: 2 },
        ],
      ])
      const mockService = {
        requestHandler: (request: unknown) => {
          const [uuid] = request as [string, string, unknown]
          return Promise.resolve([
            uuid,
            { state: { templateStatistics }, status: ResponseStatus.SUCCESS },
          ] as unknown as ProtocolResponse)
        },
      }

      const result = await server.callInvokeProcedure(
        ProcedureName.SIMULATOR_STATE,
        {},
        mockService
      )

      assert.strictEqual(result.isError, undefined)
      const text = result.content[0]
      assert.ok('text' in text)
      const parsed = JSON.parse(text.text) as {
        state: { templateStatistics: Record<string, unknown> }
      }
      assert.deepStrictEqual(parsed.state.templateStatistics, {
        'test-template': {
          added: 2,
          configured: 2,
          indexes: [1, 2],
          provisioned: 0,
          started: 2,
        },
      })
    })

    await it('should return error response when service throws', async () => {
      const mockService = {
        requestHandler: async () => Promise.reject(new Error('Service failure')),
      }

      const result = await server.callInvokeProcedure(
        ProcedureName.LIST_CHARGING_STATIONS,
        {},
        mockService
      )

      assertToolError(result, 'Service failure')
    })

    await it('should return timeout error after MCP_TOOL_TIMEOUT_MS', async t => {
      await withMockTimers(t, ['setTimeout'], async () => {
        // Arrange - service returns undefined (broadcast/async) and never resolves
        const mockService = {
          requestHandler: async () => Promise.resolve(undefined),
        }

        // Act
        const resultPromise = server.callInvokeProcedure(
          ProcedureName.START_CHARGING_STATION,
          {},
          mockService
        )

        // Allow the service.requestHandler microtask to complete
        await Promise.resolve()
        await Promise.resolve()

        // Tick past the 30s timeout
        t.mock.timers.tick(30_000)

        const result = await resultPromise

        // Assert
        assertToolError(result, 'timed out')
      })
    })
  })

  await describe('checkVersionCompatibility', async () => {
    await it('should return undefined when both payloads are undefined', () => {
      const result = server.callCheckVersionCompatibility(
        undefined,
        undefined,
        undefined,
        ProcedureName.AUTHORIZE
      )

      assert.strictEqual(result, undefined)
    })

    await it('should return undefined when ocpp16Payload matches 1.6 station', () => {
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_16)
      )

      const result = server.callCheckVersionCompatibility(
        [TEST_HASH_ID],
        { idTag: 'TAG1' },
        undefined,
        ProcedureName.AUTHORIZE
      )

      assert.strictEqual(result, undefined)
    })

    await it('should return undefined when ocpp20Payload matches 2.0 station', () => {
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_20)
      )

      const result = server.callCheckVersionCompatibility(
        [TEST_HASH_ID],
        undefined,
        { idToken: {} },
        ProcedureName.AUTHORIZE
      )

      assert.strictEqual(result, undefined)
    })

    await it('should return undefined when ocpp20Payload matches 2.0.1 station', () => {
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_201)
      )

      const result = server.callCheckVersionCompatibility(
        [TEST_HASH_ID],
        undefined,
        { idToken: {} },
        ProcedureName.AUTHORIZE
      )

      assert.strictEqual(result, undefined)
    })

    await it('should return error when ocpp16Payload sent to 2.0 station', () => {
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_20)
      )

      const result = server.callCheckVersionCompatibility(
        [TEST_HASH_ID],
        { idTag: 'TAG1' },
        undefined,
        ProcedureName.AUTHORIZE
      )

      assert.ok(result != null, 'Expected error result')
      assertToolError(result, TEST_HASH_ID)
      const text = result.content[0]
      assert.ok('text' in text)
      assert.ok(text.text.includes('ocpp20Payload'))
    })

    await it('should return error when ocpp20Payload sent to 1.6 station', () => {
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_16)
      )

      const result = server.callCheckVersionCompatibility(
        [TEST_HASH_ID],
        undefined,
        { idToken: {} },
        ProcedureName.AUTHORIZE
      )

      assert.ok(result != null, 'Expected error result')
      assertToolError(result, TEST_HASH_ID)
      const text = result.content[0]
      assert.ok('text' in text)
      assert.ok(text.text.includes('ocpp16Payload'))
    })

    await it('should check only specified hashIds when provided', () => {
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_16)
      )
      server.setChargingStationData(
        TEST_HASH_ID_2,
        createMockChargingStationDataWithVersion(TEST_HASH_ID_2, OCPPVersion.VERSION_20)
      )

      const result = server.callCheckVersionCompatibility(
        [TEST_HASH_ID],
        { idTag: 'TAG1' },
        undefined,
        ProcedureName.AUTHORIZE
      )

      assert.strictEqual(result, undefined)
    })

    await it('should check all stations when hashIds is undefined', () => {
      server.setChargingStationData(
        TEST_HASH_ID,
        createMockChargingStationDataWithVersion(TEST_HASH_ID, OCPPVersion.VERSION_16)
      )
      server.setChargingStationData(
        TEST_HASH_ID_2,
        createMockChargingStationDataWithVersion(TEST_HASH_ID_2, OCPPVersion.VERSION_20)
      )

      const result = server.callCheckVersionCompatibility(
        undefined,
        { idTag: 'TAG1' },
        undefined,
        ProcedureName.AUTHORIZE
      )

      assert.ok(result != null, 'Expected error result')
      assertToolError(result, TEST_HASH_ID_2)
    })
  })

  await describe('readRequestBody', async () => {
    await it('should resolve with parsed JSON on valid body', async () => {
      const expected = { jsonrpc: '2.0', method: 'tools/list' }
      const mockReq = Readable.from([Buffer.from(JSON.stringify(expected))])

      const result = await server.callReadRequestBody(mockReq as unknown as IncomingMessage)
      assert.deepStrictEqual(result, expected)
    })

    await it('should reject with PayloadTooLargeError when payload too large', async () => {
      const oversizedChunk = Buffer.alloc(DEFAULT_MAX_PAYLOAD_SIZE_BYTES + 1)
      const mockReq = Readable.from([oversizedChunk])

      await assert.rejects(
        server.callReadRequestBody(mockReq as unknown as IncomingMessage),
        PayloadTooLargeError
      )
    })

    await it('should reject with error on invalid JSON', async () => {
      const mockReq = Readable.from([Buffer.from('not valid json {{{')])

      await assert.rejects(server.callReadRequestBody(mockReq as unknown as IncomingMessage))
    })

    await it('should reject with error on stream error', async () => {
      const mockReq = new Readable({
        read () {
          this.destroy(new Error('Connection reset'))
        },
      })

      await assert.rejects(
        server.callReadRequestBody(mockReq as unknown as IncomingMessage),
        (error: Error) => {
          assert.strictEqual(error.message, 'Connection reset')
          return true
        }
      )
    })
  })

  await describe('loadOcppSchemas', async () => {
    await it('should load and cache OCPP schemas from disk', () => {
      const cache = server.callLoadOcppSchemas()

      assert.ok(cache.size > 0, 'Schema cache should not be empty')
      const authorizeSchemas = cache.get(ProcedureName.AUTHORIZE)
      assert.ok(authorizeSchemas != null, 'Should have schemas for authorize')
      assert.ok(authorizeSchemas.ocpp16 != null, 'Should have OCPP 1.6 schema for authorize')
      assert.ok(authorizeSchemas.ocpp20 != null, 'Should have OCPP 2.0 schema for authorize')
    })

    await it('should only cache entries that have at least one schema loaded', () => {
      const cache = server.callLoadOcppSchemas()

      for (const [, entry] of cache) {
        assert.ok(
          entry.ocpp16 != null || entry.ocpp20 != null,
          'Cached entry should have at least one schema'
        )
      }
    })
  })

  await describe('metrics endpoint when uiServer.type=mcp (issue #1917)', async () => {
    await it('should serve Prometheus exposition on GET /metrics when enabled', async t => {
      const mcpServer = new TestableUIMCPServer(createMcpMetricsConfig())
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(buildMcpMetricsRequest(), res)
        await awaitFinish(res)
        assert.strictEqual(res.statusCode, 200)
        assert.match(res.headers['Content-Type'] ?? '', /^text\/plain;\s*version=0\.0\.4/)
        assert.strictEqual(
          extractGaugeValue(res.body ?? '', 'simulator_started'),
          1,
          'simulator_started must be 1 from the enrichBootstrapForMetrics fixture'
        )
        assert.match(res.body ?? '', /^# HELP simulator_started /m)
        assert.match(res.body ?? '', /^# TYPE simulator_started gauge$/m)
      } finally {
        mcpServer.stop()
      }
    })

    await it('should return 404 on GET /metrics when metrics.enabled=false (default)', t => {
      const mcpServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          options: { host: '127.0.0.1', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(buildMcpMetricsRequest(), res)
        assert.strictEqual(res.statusCode, 404)
      } finally {
        mcpServer.stop()
      }
    })

    await it('should return 404 on POST /metrics (transport-method parity with HTTP/WS)', t => {
      const mcpServer = new TestableUIMCPServer(createMcpMetricsConfig())
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(buildMcpMetricsRequest({ method: 'POST' }), res)
        assert.strictEqual(res.statusCode, 404)
      } finally {
        mcpServer.stop()
      }
    })

    await it('should still return 404 on unknown paths after /metrics is enabled', t => {
      const mcpServer = new TestableUIMCPServer(createMcpMetricsConfig())
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(
          buildMcpMetricsRequest({
            method: 'GET',
            url: '/unknown',
          }),
          res
        )
        assert.strictEqual(res.statusCode, 404)
      } finally {
        mcpServer.stop()
      }
    })

    await it('should inherit AccessPolicy denial — 403 on non-loopback without TLS', t => {
      const mcpServer = new TestableUIMCPServer(
        createMcpMetricsConfig({
          accessPolicy: {
            allowedHosts: ['gateway.example.com'],
            allowedOrigins: [],
            allowLoopbackProxy: false,
            requireTlsForNonLoopback: true,
            trustedProxies: [],
          },
        })
      )
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(
          buildMcpMetricsRequest({
            headers: { host: 'gateway.example.com' },
            socket: { encrypted: false, remoteAddress: '203.0.113.10' },
          }),
          res
        )
        assert.strictEqual(res.statusCode, 403)
      } finally {
        mcpServer.stop()
      }
    })

    await it('should return 401 without credentials when authentication is enabled', t => {
      const mcpServer = new TestableUIMCPServer(
        createMcpMetricsConfig({
          authentication: {
            enabled: true,
            password: 'pw',
            type: AuthenticationType.BASIC_AUTH,
            username: 'user',
          },
        })
      )
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(buildMcpMetricsRequest(), res)
        assert.strictEqual(res.statusCode, 401)
        assert.strictEqual(res.headers['WWW-Authenticate'], 'Basic realm=users')
      } finally {
        mcpServer.stop()
      }
    })

    await it('should return 200 with valid Basic Auth credentials', async t => {
      const mcpServer = new TestableUIMCPServer(
        createMcpMetricsConfig({
          authentication: {
            enabled: true,
            password: 'pw',
            type: AuthenticationType.BASIC_AUTH,
            username: 'user',
          },
        })
      )
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const credentials = Buffer.from('user:pw').toString('base64')
        const res = new MockServerResponse()
        mcpServer.emitRequest(
          buildMcpMetricsRequest({
            headers: { authorization: `Basic ${credentials}`, host: 'localhost' },
          }),
          res
        )
        await awaitFinish(res)
        assert.strictEqual(res.statusCode, 200)
      } finally {
        mcpServer.stop()
      }
    })

    await it('should return 404 (not 401) on GET /metrics when metrics.enabled=false and authentication.enabled=true', t => {
      const mcpServer = new TestableUIMCPServer(
        createMockUIServerConfiguration({
          authentication: {
            enabled: true,
            password: 'pw',
            type: AuthenticationType.BASIC_AUTH,
            username: 'user',
          },
          options: { host: '127.0.0.1', port: 0 },
          type: ApplicationProtocol.MCP,
        })
      )
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(buildMcpMetricsRequest(), res)
        assert.strictEqual(res.statusCode, 404)
        assert.strictEqual(res.headers['WWW-Authenticate'], undefined)
      } finally {
        mcpServer.stop()
      }
    })

    await it('should respond 200 with empty body on HEAD /metrics per RFC 9110 §9.3.2', async t => {
      const mcpServer = new TestableUIMCPServer(createMcpMetricsConfig())
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const res = new MockServerResponse()
        mcpServer.emitRequest(buildMcpMetricsRequest({ method: 'HEAD' }), res)
        await awaitFinish(res)
        assert.strictEqual(res.statusCode, 200)
        assert.match(res.headers['Content-Type'] ?? '', /^text\/plain;\s*version=0\.0\.4/)
        assert.strictEqual(res.body, undefined, 'HEAD response body must be empty')
      } finally {
        mcpServer.stop()
      }
    })

    await it('should emit explicit Content-Length on both HEAD and GET /metrics (RFC 9110 §9.3.2 parity)', async t => {
      const mcpServer = new TestableUIMCPServer(createMcpMetricsConfig())
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        const getRes = new MockServerResponse()
        const headRes = new MockServerResponse()
        mcpServer.emitRequest(buildMcpMetricsRequest(), getRes)
        mcpServer.emitRequest(buildMcpMetricsRequest({ method: 'HEAD' }), headRes)
        await drainResponses([getRes, headRes])
        const getLen = Number(getRes.headers['Content-Length'])
        const headLen = Number(headRes.headers['Content-Length'])
        assert.strictEqual(
          getLen,
          Buffer.byteLength(getRes.body ?? '', 'utf8'),
          'GET Content-Length must equal body byte length'
        )
        assert.strictEqual(
          headLen,
          getLen,
          'HEAD Content-Length must equal GET length (RFC 9110 §9.3.2)'
        )
        assert.strictEqual(headRes.body, undefined, 'HEAD body must be empty')
      } finally {
        mcpServer.stop()
      }
    })

    await it('should NOT call req.destroy() on the 404 fallback when req.httpVersionMajor >= 2 (HTTP/2 stream lifecycle)', t => {
      const mcpServer = new TestableUIMCPServer(createMcpMetricsConfig())
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        let destroyCount = 0
        const req = buildMcpMetricsRequest({ complete: false, url: '/unknown' })
        ;(
          req as IncomingMessage & {
            destroy: () => IncomingMessage
            httpVersionMajor: number
          }
        ).destroy = () => {
          destroyCount++
          return req
        }
        ;(req as IncomingMessage & { httpVersionMajor: number }).httpVersionMajor = 2
        const res = new MockServerResponse()
        mcpServer.emitRequest(req, res)
        assert.strictEqual(res.statusCode, 404, 'response still rendered first')
        assert.strictEqual(
          destroyCount,
          0,
          'HTTP/2 streams must not be destroyed by renderNotFoundAndDestroy (stream lifecycle is owned by the Http2Stream)'
        )
      } finally {
        mcpServer.stop()
      }
    })

    await it('should NOT call req.destroy() on the 404 fallback when req.httpVersionMajor === 3 (HTTP/3 future-proofing)', t => {
      const mcpServer = new TestableUIMCPServer(createMcpMetricsConfig())
      enrichBootstrapForMetrics(mcpServer)
      mcpServer.mockListen(t)
      try {
        mcpServer.start()
        let destroyCount = 0
        const req = buildMcpMetricsRequest({ complete: false, url: '/unknown' })
        ;(
          req as IncomingMessage & {
            destroy: () => IncomingMessage
            httpVersionMajor: number
          }
        ).destroy = () => {
          destroyCount++
          return req
        }
        ;(req as IncomingMessage & { httpVersionMajor: number }).httpVersionMajor = 3
        const res = new MockServerResponse()
        mcpServer.emitRequest(req, res)
        assert.strictEqual(res.statusCode, 404)
        assert.strictEqual(
          destroyCount,
          0,
          'destroyHttp1SocketIfPending must short-circuit on httpVersionMajor >= 2 (locks the `>= 2` semantic against a future `=== 2` regression)'
        )
      } finally {
        mcpServer.stop()
      }
    })
  })
})
