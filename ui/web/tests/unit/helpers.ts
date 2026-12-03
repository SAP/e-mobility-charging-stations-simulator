/**
 * @file Shared test utilities for Vue.js web UI unit tests
 * @description MockWebSocket, withSetup composable helper, mock factories.
 */
import { ResponseStatus, WebSocketReadyState } from 'ui-common'
import { vi } from 'vitest'
import { type App, createApp } from 'vue'

// ── MockUIClient ──────────────────────────────────────────────────────────────

export interface MockUIClient {
  addChargingStations: ReturnType<typeof vi.fn>
  authorize: ReturnType<typeof vi.fn>
  changeConfiguration: ReturnType<typeof vi.fn>
  closeConnection: ReturnType<typeof vi.fn>
  deleteChargingStation: ReturnType<typeof vi.fn>
  isConnected: ReturnType<typeof vi.fn>
  listChargingStations: ReturnType<typeof vi.fn>
  listTemplates: ReturnType<typeof vi.fn>
  lockConnector: ReturnType<typeof vi.fn>
  onRefresh: ReturnType<typeof vi.fn>
  openConnection: ReturnType<typeof vi.fn>
  registerWSEventListener: ReturnType<typeof vi.fn>
  setConfiguration: ReturnType<typeof vi.fn>
  setConnectorStatus: ReturnType<typeof vi.fn>
  setSupervisionUrl: ReturnType<typeof vi.fn>
  simulatorState: ReturnType<typeof vi.fn>
  startAutomaticTransactionGenerator: ReturnType<typeof vi.fn>
  startChargingStation: ReturnType<typeof vi.fn>
  startSimulator: ReturnType<typeof vi.fn>
  startTransaction: ReturnType<typeof vi.fn>
  stopAutomaticTransactionGenerator: ReturnType<typeof vi.fn>
  stopChargingStation: ReturnType<typeof vi.fn>
  stopSimulator: ReturnType<typeof vi.fn>
  stopTransaction: ReturnType<typeof vi.fn>
  unlockConnector: ReturnType<typeof vi.fn>
  unregisterWSEventListener: ReturnType<typeof vi.fn>
}

// ── ButtonStub ────────────────────────────────────────────────────────────────

/** Functional Button stub that preserves click event propagation. */
export const ButtonStub = {
  emits: ['click'],
  template: '<button @click="$emit(\'click\')"><slot /></button>',
}

// ── MockWebSocket ─────────────────────────────────────────────────────────────

export class MockWebSocket {
  static readonly CLOSED = WebSocketReadyState.CLOSED
  static readonly CLOSING = WebSocketReadyState.CLOSING
  static lastInstance: MockWebSocket | null = null
  static readonly OPEN = WebSocketReadyState.OPEN

  addEventListener: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  readonly CLOSED = WebSocketReadyState.CLOSED
  readonly CLOSING = WebSocketReadyState.CLOSING
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onopen: (() => void) | null = null
  readonly OPEN = WebSocketReadyState.OPEN
  readyState: number = WebSocketReadyState.CONNECTING
  removeEventListener: ReturnType<typeof vi.fn>
  send: ReturnType<typeof vi.fn>
  sentMessages: string[] = []

  constructor (
    public readonly url = '',
    public readonly protocols: string | string[] = []
  ) {
    MockWebSocket.lastInstance = this
    this.addEventListener = vi.fn()
    this.close = vi.fn()
    this.removeEventListener = vi.fn()
    // Intercept send to capture messages
    this.send = vi.fn((data: string) => {
      this.sentMessages.push(data)
    })
  }

  simulateClose (code = 1000, reason = ''): void {
    this.readyState = MockWebSocket.CLOSED
    const event = { code, reason } as CloseEvent
    this.onclose?.(event)
  }

  simulateError (): void {
    const event = new Event('error')
    this.onerror?.(event)
  }

  simulateMessage (data: unknown): void {
    const event = { data: JSON.stringify(data) } as MessageEvent<string>
    this.onmessage?.(event)
  }

  simulateOpen (): void {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }
}

// ── createMockUIClient ────────────────────────────────────────────────────────

/**
 * Creates a mock UIClient. Async methods return success responses; event listener and configuration methods are synchronous stubs.
 * @returns MockUIClient with all methods mocked
 */
export function createMockUIClient (): MockUIClient {
  const successResponse = { status: ResponseStatus.SUCCESS }
  return {
    addChargingStations: vi.fn().mockResolvedValue(successResponse),
    authorize: vi.fn().mockResolvedValue(successResponse),
    changeConfiguration: vi.fn().mockResolvedValue(successResponse),
    closeConnection: vi.fn().mockResolvedValue(successResponse),
    deleteChargingStation: vi.fn().mockResolvedValue(successResponse),
    isConnected: vi.fn().mockReturnValue(false),
    listChargingStations: vi.fn().mockResolvedValue({ ...successResponse, chargingStations: [] }),
    listTemplates: vi.fn().mockResolvedValue({ ...successResponse, templates: [] }),
    lockConnector: vi.fn().mockResolvedValue(successResponse),
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    onRefresh: vi.fn().mockReturnValue(() => {}),
    openConnection: vi.fn().mockResolvedValue(successResponse),
    registerWSEventListener: vi.fn(),
    setConfiguration: vi.fn(),
    setConnectorStatus: vi.fn().mockResolvedValue(successResponse),
    setSupervisionUrl: vi.fn().mockResolvedValue(successResponse),
    simulatorState: vi
      .fn()
      .mockResolvedValue({ ...successResponse, state: { started: false, templateStatistics: {} } }),
    startAutomaticTransactionGenerator: vi.fn().mockResolvedValue(successResponse),
    startChargingStation: vi.fn().mockResolvedValue(successResponse),
    startSimulator: vi.fn().mockResolvedValue(successResponse),
    startTransaction: vi.fn().mockResolvedValue(successResponse),
    stopAutomaticTransactionGenerator: vi.fn().mockResolvedValue(successResponse),
    stopChargingStation: vi.fn().mockResolvedValue(successResponse),
    stopSimulator: vi.fn().mockResolvedValue(successResponse),
    stopTransaction: vi.fn().mockResolvedValue(successResponse),
    unlockConnector: vi.fn().mockResolvedValue(successResponse),
    unregisterWSEventListener: vi.fn(),
  }
}

// ── withSetup ─────────────────────────────────────────────────────────────────
// Official Vue core team pattern for testing composables with lifecycle hooks

/**
 * Creates an emulated native-modal environment for jsdom. jsdom has no native modal state, so
 * this installs showModal/close/:modal semantics and a querySelector('dialog:modal') mock.
 * @returns Scaffold exposing the modal state set and install/restore/openModal/mockModalQuery actions
 */
export function createModalScaffold (): {
  install: (ownerDocument?: Document) => void
  mockModalQuery: (ownerDocument: Document) => void
  modalDialogs: Set<HTMLDialogElement>
  openModal: (ownerDocument?: Document) => HTMLDialogElement
  restore: () => void
} {
  const modalDialogs = new Set<HTMLDialogElement>()
  const dialogPrototype = HTMLDialogElement.prototype
  const originalDescriptors = {
    close: Object.getOwnPropertyDescriptor(dialogPrototype, 'close'),
    showModal: Object.getOwnPropertyDescriptor(dialogPrototype, 'showModal'),
  }

  /**
   * Emulates the native modal selector using the dialogs actually shown modally.
   * @param ownerDocument - Document whose native modal state is queried
   */
  function mockModalQuery (ownerDocument: Document): void {
    const querySelector = (selectors: string) =>
      ownerDocument.querySelectorAll(selectors).item(0)
    vi.spyOn(ownerDocument, 'querySelector').mockImplementation((selectors: string) => {
      if (selectors === 'dialog:modal') {
        return (
          [...ownerDocument.querySelectorAll('dialog')].find(dialog => dialog.matches(':modal')) ??
          null
        )
      }
      return querySelector(selectors)
    })
  }

  /**
   * Attaches a dialog shown modally to the owner document.
   * @param ownerDocument - Document receiving the native dialog
   * @returns Connected dialog shown with native modal semantics
   */
  function openModal (ownerDocument = document): HTMLDialogElement {
    const dialog = ownerDocument.createElement('dialog')
    ownerDocument.body.append(dialog)
    dialog.showModal()
    return dialog
  }

  /**
   * Installs the matches spy, showModal/close semantics, and the dialog:modal query mock.
   * @param ownerDocument - Document whose native modal state is queried
   */
  function install (ownerDocument = document): void {
    const matches = Object.getOwnPropertyDescriptor(Element.prototype, 'matches')?.value as (
      this: Element,
      selectors: string
    ) => boolean
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
      this: Element,
      selectors: string
    ) {
      if (selectors === ':modal') {
        return this instanceof HTMLDialogElement && modalDialogs.has(this)
      }
      return matches.call(this, selectors)
    })
    Object.defineProperty(dialogPrototype, 'showModal', {
      configurable: true,
      value: function showModal (this: HTMLDialogElement) {
        this.setAttribute('open', '')
        modalDialogs.add(this)
      },
      writable: true,
    })
    Object.defineProperty(dialogPrototype, 'close', {
      configurable: true,
      value: function close (this: HTMLDialogElement) {
        if (!this.open) return
        this.removeAttribute('open')
        modalDialogs.delete(this)
        this.dispatchEvent(new Event('close'))
      },
      writable: true,
    })
    mockModalQuery(ownerDocument)
  }

  /**
   *
   */
  /**
   * Clears the modal state and restores the original dialog prototype descriptors.
   */
  function restore (): void {
    modalDialogs.clear()
    for (const key of ['close', 'showModal'] as const) {
      const descriptor = originalDescriptors[key]
      if (descriptor == null) {
        Reflect.deleteProperty(dialogPrototype, key)
      } else {
        Object.defineProperty(dialogPrototype, key, descriptor)
      }
    }
  }

  return { install, mockModalQuery, modalDialogs, openModal, restore }
}

// ── Modal scaffold ─────────────────────────────────────────────────────────

/**
 * Composable testing helper per Vue core team pattern. Creates a minimal app to run composable with lifecycle hooks.
 * @param composable - The composable function to test
 * @param options - Optional configuration with provide object
 * @param options.provide - Optional provide object for dependency injection
 * @returns Tuple of [composable result, app instance]
 */
export function withSetup<T> (
  composable: () => T,
  options?: { provide?: Record<string, unknown> }
): [T, App] {
  let result!: T
  const app = createApp({
    setup () {
      result = composable()
      // Suppress missing template warning
      return () => null
    },
  })
  if (options?.provide != null) {
    for (const [key, value] of Object.entries(options.provide)) {
      app.provide(key, value)
    }
  }
  app.mount(document.createElement('div'))
  return [result, app]
}
