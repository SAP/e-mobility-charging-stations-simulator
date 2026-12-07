import type { ValidateFunction } from 'ajv'

import type { ChargingStation } from '../../charging-station/index.js'
import type { OCPPResponseService } from './OCPPResponseService.js'

import { OCPPError } from '../../exception/index.js'
import { PerformanceStatistics } from '../../performance/index.js'
import {
  ChargingStationEvents,
  type ErrorCallback,
  type ErrorResponse,
  ErrorType,
  IncomingRequestCommand,
  type JsonType,
  MessageType,
  type OCPPCommandName,
  type OCPPVersion,
  type OutgoingRequest,
  type PendingRequestCancellationCallback,
  RequestCommand,
  type RequestParams,
  type Response,
  type ResponseCallback,
  type ResponseType,
} from '../../types/index.js'
import {
  clampToSafeTimerValue,
  Constants,
  ensureError,
  formatDurationMilliSeconds,
  generateUUID,
  getEnumStringValue,
  getErrorMessage,
  getMessageTypeString,
  handleSendMessageError,
  isEmpty,
  logger,
} from '../../utils/index.js'
import { OCPPConstants } from './OCPPConstants.js'
import {
  type Ajv,
  createAjv,
  isRequestCommandSupported,
  validatePayload,
} from './OCPPServiceUtils.js'

const requireOCPPCommand = <T extends IncomingRequestCommand | RequestCommand>(
  commands: Readonly<Record<string, T>>,
  commandName: string
): T => {
  const command = getEnumStringValue(commands, commandName)
  if (command == null) {
    throw new OCPPError(ErrorType.NOT_SUPPORTED, `Unknown OCPP command '${commandName}'`)
  }
  return command
}

interface OutgoingCallCancellationState {
  readonly destructiveError: OCPPError | undefined
  readonly destructiveGeneration: number
  readonly generation: number
  readonly latestError: OCPPError
}

interface OutgoingCallGate {
  activeDeadline?: number
  activeMessageId?: string
  readonly waiters: OutgoingCallWaiter[]
}

interface OutgoingCallWaiter {
  readonly messageId: string
  readonly reject: (reason: OCPPError) => void
  readonly resolve: () => void
  readonly retainOnCancellation?: () => boolean
  readonly slotTimeoutMs: number
}

interface PendingSendOperation {
  materialize: (error: OCPPError) => void
  readonly materialized: boolean
  readonly promise: Promise<ResponseType>
  rejectBeforeSend: (error: OCPPError, notifyTransportError: boolean) => void
  start: () => void
}

interface PreSendBufferedCall {
  materialize: (error: OCPPError) => void
  readonly materialized: boolean
  readonly messageId: string
}

const defaultRequestParams: RequestParams = {
  skipBufferingOnError: false,
  throwError: false,
  triggerMessage: false,
}

const moduleName = 'OCPPRequestService'

export abstract class OCPPRequestService {
  private static readonly instances = new Map<
    new (ocppResponseService: OCPPResponseService) => OCPPRequestService,
    OCPPRequestService
  >()

  protected readonly ajv: Ajv
  protected readonly moduleName: string
  protected abstract payloadValidatorFunctions: Map<RequestCommand, ValidateFunction<JsonType>>
  private readonly ocppResponseService: OCPPResponseService
  private readonly outgoingCallCancellationStates = new WeakMap<
    ChargingStation,
    OutgoingCallCancellationState
  >()

  private readonly outgoingCallGates = new WeakMap<ChargingStation, OutgoingCallGate>()
  private readonly preSendBufferedCalls = new WeakMap<
    ChargingStation,
    Map<string, PreSendBufferedCall>
  >()

  private readonly version: OCPPVersion

  protected constructor (
    version: OCPPVersion,
    ocppResponseService: OCPPResponseService,
    moduleName: string
  ) {
    this.version = version
    this.moduleName = moduleName
    this.ajv = createAjv()
    this.ocppResponseService = ocppResponseService
    this.requestHandler = this.requestHandler.bind(this)
    this.buildRequestPayload = this.buildRequestPayload.bind(this)
    this.sendMessage = this.sendMessage.bind(this)
    this.sendResponse = this.sendResponse.bind(this)
    this.sendError = this.sendError.bind(this)
    this.internalSendMessage = this.internalSendMessage.bind(this)
    this.buildMessageToSend = this.buildMessageToSend.bind(this)
    this.validateRequestPayload = this.validateRequestPayload.bind(this)
    this.validateIncomingRequestResponsePayload =
      this.validateIncomingRequestResponsePayload.bind(this)
  }

  public static getInstance<T extends OCPPRequestService>(
    this: new (ocppResponseService: OCPPResponseService) => T,
    ocppResponseService: OCPPResponseService
  ): T {
    if (!OCPPRequestService.instances.has(this)) {
      OCPPRequestService.instances.set(this, new this(ocppResponseService))
    }
    return OCPPRequestService.instances.get(this) as T
  }

  /**
   * Acquires the station-wide FIFO slot for one outgoing CALL. CALLRESULT and
   * CALLERROR frames never use this gate.
   * @param chargingStation - Station that owns the OCPP-J connection
   * @param messageId - Correlation id of the outgoing CALL
   * @param timeoutMs - Maximum duration of this CALL slot
   * @param retainOnCancellation - Optional predicate deciding whether lifecycle cancellation
   * preserves this CALL
   */
  public async acquireOutgoingCall (
    chargingStation: ChargingStation,
    messageId: string,
    timeoutMs: number,
    retainOnCancellation?: () => boolean
  ): Promise<void> {
    let gate = this.outgoingCallGates.get(chargingStation)
    if (gate == null) {
      gate = { waiters: [] }
      this.outgoingCallGates.set(chargingStation, gate)
    }
    const boundedSlotTimeoutMs = clampToSafeTimerValue(timeoutMs)
    if (gate.activeMessageId == null) {
      gate.activeMessageId = messageId
      gate.activeDeadline = Date.now() + boundedSlotTimeoutMs
      return
    }
    if (gate.waiters.length >= Constants.MAX_OUTGOING_CALL_WAITERS) {
      throw new OCPPError(
        ErrorType.GENERIC_ERROR,
        `Outgoing CALL gate waiter limit of ${Constants.MAX_OUTGOING_CALL_WAITERS.toString()} reached for message id '${messageId}'`
      )
    }
    await new Promise<void>((resolve, reject: (reason: OCPPError) => void) => {
      let waiterTimeout: NodeJS.Timeout | undefined
      const clearWaiterTimeout = (): void => {
        if (waiterTimeout != null) {
          clearTimeout(waiterTimeout)
          waiterTimeout = undefined
        }
      }
      const maximumTimerValue = clampToSafeTimerValue(Number.MAX_SAFE_INTEGER)
      const addBudget = (totalMs: number, slotTimeoutMs: number): number =>
        totalMs > maximumTimerValue - slotTimeoutMs ? maximumTimerValue : totalMs + slotTimeoutMs
      const now = Date.now()
      let waiterTimeoutMs = Math.max(0, (gate.activeDeadline ?? now) - now)
      for (const waiter of gate.waiters) {
        waiterTimeoutMs = addBudget(waiterTimeoutMs, waiter.slotTimeoutMs)
      }
      waiterTimeoutMs = addBudget(waiterTimeoutMs, boundedSlotTimeoutMs)
      const waiter: OutgoingCallWaiter = {
        messageId,
        reject: reason => {
          clearWaiterTimeout()
          reject(reason)
        },
        resolve: () => {
          clearWaiterTimeout()
          resolve()
        },
        retainOnCancellation,
        slotTimeoutMs: boundedSlotTimeoutMs,
      }
      gate.waiters.push(waiter)
      waiterTimeout = setTimeout(() => {
        const waiterIndex = gate.waiters.indexOf(waiter)
        if (waiterIndex < 0) return
        gate.waiters.splice(waiterIndex, 1)
        waiter.reject(
          new OCPPError(
            ErrorType.GENERIC_ERROR,
            `Timeout ${formatDurationMilliSeconds(waiterTimeoutMs)} waiting to acquire the outgoing CALL gate for message id '${messageId}'`
          )
        )
      }, waiterTimeoutMs)
    })
  }

  /**
   * Cancels one queued outgoing CALL without disturbing the active CALL.
   * @param chargingStation - Station that owns the OCPP-J connection
   * @param messageId - Correlation id of the queued CALL
   * @param error - Typed cancellation delivered to the waiter
   * @returns Whether a matching queued waiter was cancelled
   */
  public cancelOutgoingCallWaiter (
    chargingStation: ChargingStation,
    messageId: string,
    error: OCPPError
  ): boolean {
    const gate = this.outgoingCallGates.get(chargingStation)
    if (gate == null || gate.activeMessageId === messageId) return false
    const waiterIndex = gate.waiters.findIndex(waiter => waiter.messageId === messageId)
    if (waiterIndex < 0) return false
    const [waiter] = gate.waiters.splice(waiterIndex, 1)
    waiter.reject(error)
    return true
  }

  /**
   * Rejects pending requests so their response timers and captured station
   * state are released when the station stops. Buffered CALLs remain registered
   * for replay, and explicitly retained graceful-stop CALLs keep awaiting their
   * response, unless final shutdown or permanent deletion cancels them.
   * @param chargingStation - Station whose pending requests are cancelled
   * @param message - Error message delivered to pending callers
   * @param discardBufferedRequests - Whether deferred CALL frames and callbacks are discarded
   * @param options - Cancellation behavior for queued and in-flight transport sends
   * @param options.bufferInFlightSends - Settle in-flight sends through their normal buffer policy
   * @param options.handleTransportStartedSends - Settle only sends already handed to the transport
   * @param options.preserveRetainableWaiters - Keep queued CALLs whose request policy permits replay
   */
  public cancelPendingRequests (
    chargingStation: ChargingStation,
    message = 'Charging station stopped while awaiting an OCPP response',
    discardBufferedRequests = false,
    {
      bufferInFlightSends = false,
      handleTransportStartedSends = false,
      preserveRetainableWaiters = !discardBufferedRequests && !bufferInFlightSends,
    }: {
      bufferInFlightSends?: boolean
      handleTransportStartedSends?: boolean
      preserveRetainableWaiters?: boolean
    } = {}
  ): void {
    const cancellationError = new OCPPError(ErrorType.GENERIC_ERROR, message)
    this.updateOutgoingCallCancellationState(
      chargingStation,
      cancellationError,
      discardBufferedRequests
    )
    const detachedWaiters = this.cancelOutgoingCallWaiters(
      chargingStation,
      preserveRetainableWaiters
    )
    const bufferedRequestIds = discardBufferedRequests
      ? undefined
      : chargingStation.getBufferedRequestIds()
    // Clear buffered frames before invoking callbacks. Their terminal cleanup
    // can then remain idempotent without repeatedly scanning a shrinking queue.
    if (discardBufferedRequests) chargingStation.clearMessageBuffer()
    for (const [
      messageId,
      [, errorCallback, , , cancelPendingSend],
    ] of chargingStation.requests.entries()) {
      if (bufferedRequestIds?.has(messageId) === true) {
        // A replay already in flight must stay queued and stop the active drain;
        // a merely queued CALL is retained without changing its position.
        chargingStation.retainBufferedRequest(messageId)
        cancelPendingSend?.(cancellationError, {
          handleTransportStartedSend: true,
          preserveRetainableWaiter: preserveRetainableWaiters,
        })
        this.releaseOutgoingCall(chargingStation, messageId)
        continue
      }
      // Preserve shutdown-critical CALLs before their send timers and initiating promises are settled.
      if (
        !discardBufferedRequests &&
        cancelPendingSend?.(cancellationError, {
          bufferInFlightSend: bufferInFlightSends,
          handleTransportStartedSend: handleTransportStartedSends,
          preserveRetainableWaiter: preserveRetainableWaiters,
        }) === true
      ) {
        continue
      }
      chargingStation.requests.delete(messageId)
      errorCallback(cancellationError, false)
    }
    this.materializePreSendBufferedCalls(
      chargingStation,
      detachedWaiters,
      cancellationError,
      discardBufferedRequests,
      preserveRetainableWaiters
    )
    for (const waiter of detachedWaiters) waiter.reject(cancellationError)
  }

  /**
   * Releases an outgoing CALL slot after its terminal transport outcome.
   * @param chargingStation - Station that owns the OCPP-J connection
   * @param messageId - Correlation id of the completed CALL
   */
  public releaseOutgoingCall (chargingStation: ChargingStation, messageId: string): void {
    const gate = this.outgoingCallGates.get(chargingStation)
    if (gate?.activeMessageId !== messageId) return
    const next = gate.waiters.shift()
    if (next == null) {
      this.outgoingCallGates.delete(chargingStation)
      return
    }
    gate.activeMessageId = next.messageId
    gate.activeDeadline = Date.now() + next.slotTimeoutMs
    next.resolve()
  }

  /**
   * Sends an OCPP request and awaits its response.
   * @param chargingStation - Target charging station.
   * @param commandName - OCPP request command name.
   * @param commandParams - Optional request payload.
   * @param params - Optional request behavior parameters.
   * @returns Response payload from the Central System.
   */
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  public async requestHandler<ReqType extends JsonType, ResType extends JsonType>(
    chargingStation: ChargingStation,
    commandName: RequestCommand,
    commandParams?: ReqType,
    params?: RequestParams
  ): Promise<ResType> {
    const cancellationGenerationAtRequestStart =
      this.outgoingCallCancellationStates.get(chargingStation)?.generation ?? 0
    logger.debug(
      `${chargingStation.logPrefix()} ${this.moduleName}.requestHandler: Processing '${commandName}' request`
    )
    if (isRequestCommandSupported(chargingStation, commandName)) {
      try {
        logger.debug(
          `${chargingStation.logPrefix()} ${this.moduleName}.requestHandler: Building request payload for '${commandName}'`
        )
        const requestPayload =
          params?.rawPayload === true
            ? (commandParams as ReqType)
            : this.buildRequestPayload(chargingStation, commandName, commandParams)
        const messageId = generateUUID()
        logger.debug(
          `${chargingStation.logPrefix()} ${this.moduleName}.requestHandler: Sending '${commandName}' request with message ID '${messageId}'`
        )
        await this.preRequestHook(chargingStation, commandName, commandParams)
        const response = (await this.sendMessage(
          chargingStation,
          messageId,
          requestPayload,
          commandName,
          params,
          cancellationGenerationAtRequestStart
        )) as ResType
        logger.debug(
          `${chargingStation.logPrefix()} ${this.moduleName}.requestHandler: '${commandName}' request completed successfully`
        )
        return response
      } catch (error) {
        this.logRequestHandlerError(chargingStation, commandName, error)
        throw error
      }
    }
    // OCPPError usage here is debatable: it's an error in the OCPP stack but not targeted to sendError().
    const errorMsg = `Unsupported OCPP command ${commandName}`
    logger.error(`${chargingStation.logPrefix()} ${this.moduleName}.requestHandler: ${errorMsg}`)
    throw new OCPPError(ErrorType.NOT_SUPPORTED, errorMsg, commandName, commandParams)
  }

  public async sendError (
    chargingStation: ChargingStation,
    messageId: string,
    ocppError: OCPPError,
    commandName: OCPPCommandName
  ): Promise<ResponseType> {
    try {
      return await this.internalSendMessage(
        chargingStation,
        messageId,
        ocppError,
        MessageType.CALL_ERROR_MESSAGE,
        commandName
      )
    } catch (error) {
      handleSendMessageError(
        chargingStation,
        commandName,
        MessageType.CALL_ERROR_MESSAGE,
        ensureError(error)
      )
      return null
    }
  }

  public async sendResponse (
    chargingStation: ChargingStation,
    messageId: string,
    messagePayload: JsonType,
    commandName: IncomingRequestCommand,
    params?: RequestParams
  ): Promise<ResponseType> {
    try {
      return await this.internalSendMessage(
        chargingStation,
        messageId,
        messagePayload,
        MessageType.CALL_RESULT_MESSAGE,
        commandName,
        params
      )
    } catch (error) {
      handleSendMessageError(
        chargingStation,
        commandName,
        MessageType.CALL_RESULT_MESSAGE,
        ensureError(error),
        {
          throwError: true,
        }
      )
      return null
    }
  }

  /**
   * Validates outgoing request payload against JSON schema
   * @param chargingStation - The charging station instance sending the request
   * @param commandName - OCPP command name to validate against
   * @param payload - JSON payload to validate
   * @param options - Validation policy overrides
   * @param options.forceValidation - Validate even when strict compliance is disabled
   * @returns `true` when payload validation succeeds; `false` otherwise.
   */
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  public validateRequestPayload<T extends JsonType>(
    chargingStation: ChargingStation,
    commandName: IncomingRequestCommand | RequestCommand,
    payload: T,
    { forceValidation = false }: { forceValidation?: boolean } = {}
  ): boolean {
    const requestCommand = getEnumStringValue(RequestCommand, commandName)
    return validatePayload(
      chargingStation,
      commandName,
      payload,
      requestCommand == null ? undefined : this.payloadValidatorFunctions.get(requestCommand),
      'request',
      true,
      forceValidation
    )
  }

  protected abstract buildRequestPayload (
    chargingStation: ChargingStation,
    commandName: RequestCommand,
    commandParams?: JsonType
  ): JsonType

  protected abstract getDefaultResponseTimeoutMs (chargingStation: ChargingStation): number

  protected logRequestHandlerError (
    chargingStation: ChargingStation,
    commandName: RequestCommand,
    error: unknown
  ): void {
    logger.error(
      `${chargingStation.logPrefix()} ${this.moduleName}.requestHandler: Error processing '${commandName}' request:`,
      error
    )
  }

  /**
   * Pre-request actions hook run after message id generation and before the
   * request is sent. Base implementation is a no-op; overridden per OCPP
   * version that needs a version-specific step (e.g. OCPP 1.6 StartTransaction).
   * @param _chargingStation - Target charging station.
   * @param _commandName - OCPP request command name.
   * @param _commandParams - Optional request payload.
   */
  protected preRequestHook (
    _chargingStation: ChargingStation,
    _commandName: RequestCommand,
    _commandParams?: JsonType
  ): Promise<void> | void {
    /* No-op by default */
  }

  protected async sendMessage (
    chargingStation: ChargingStation,
    messageId: string,
    messagePayload: JsonType,
    commandName: RequestCommand,
    params?: RequestParams,
    cancellationGenerationAtRequestStart?: number
  ): Promise<ResponseType> {
    params = {
      ...defaultRequestParams,
      ...params,
    }
    try {
      return await this.internalSendMessage(
        chargingStation,
        messageId,
        messagePayload,
        MessageType.CALL_MESSAGE,
        commandName,
        params,
        cancellationGenerationAtRequestStart
      )
    } catch (error) {
      handleSendMessageError(
        chargingStation,
        commandName,
        MessageType.CALL_MESSAGE,
        ensureError(error),
        {
          throwError: params.throwError,
        }
      )
      return null
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  protected validateIncomingRequestResponsePayload<T extends JsonType>(
    chargingStation: ChargingStation,
    commandName: IncomingRequestCommand | RequestCommand,
    payload: T
  ): boolean {
    const incomingRequestCommand = getEnumStringValue(IncomingRequestCommand, commandName)
    return validatePayload(
      chargingStation,
      commandName,
      payload,
      incomingRequestCommand == null
        ? undefined
        : this.ocppResponseService.incomingRequestResponsePayloadValidateFunctions.get(
          incomingRequestCommand
        ),
      'incoming request response',
      true
    )
  }

  private buildMessageToSend (
    chargingStation: ChargingStation,
    messageId: string,
    messagePayload: JsonType | OCPPError,
    messageType: MessageType,
    commandName: OCPPCommandName
  ): string {
    let messageToSend: string
    // Type of message
    switch (messageType) {
      // Error Message
      case MessageType.CALL_ERROR_MESSAGE: {
        // Build Error Message per OCPP-J §4.2.3: [4, messageId, errorCode, errorDescription, errorDetails]
        const ocppError =
          messagePayload instanceof OCPPError
            ? messagePayload
            : new OCPPError(ErrorType.INTERNAL_ERROR, getErrorMessage(messagePayload), commandName)
        messageToSend = JSON.stringify([
          messageType,
          messageId,
          ocppError.code,
          ocppError.message,
          ocppError.details ?? {
            command: ocppError.command,
          },
        ] satisfies ErrorResponse)
        break
      }
      // Request
      case MessageType.CALL_MESSAGE: {
        const requestCommand = requireOCPPCommand(RequestCommand, commandName)
        this.validateRequestPayload(chargingStation, requestCommand, messagePayload as JsonType)
        messageToSend = JSON.stringify([
          messageType,
          messageId,
          requestCommand,
          messagePayload as JsonType,
        ] satisfies OutgoingRequest)
        break
      }
      // Response
      case MessageType.CALL_RESULT_MESSAGE:
        this.validateIncomingRequestResponsePayload(
          chargingStation,
          requireOCPPCommand(IncomingRequestCommand, commandName),
          messagePayload as JsonType
        )
        messageToSend = JSON.stringify([
          messageType,
          messageId,
          messagePayload as JsonType,
        ] satisfies Response)
        break
    }
    return messageToSend
  }

  /**
   * Cancels non-retained CALLs waiting behind the active station request during lifecycle teardown.
   * @param chargingStation - Station whose queued CALLs are cancelled
   * @param preserveRetainableWaiters - Whether graceful-stop CALLs remain queued
   * @returns Detached waiters that the caller must reject
   */
  private cancelOutgoingCallWaiters (
    chargingStation: ChargingStation,
    preserveRetainableWaiters: boolean
  ): OutgoingCallWaiter[] {
    const gate = this.outgoingCallGates.get(chargingStation)
    if (gate == null) return []
    const detachedWaiters: OutgoingCallWaiter[] = []
    const waiters = gate.waiters.splice(0)
    for (const waiter of waiters) {
      if (!preserveRetainableWaiters || waiter.retainOnCancellation?.() !== true) {
        detachedWaiters.push(waiter)
      } else {
        gate.waiters.push(waiter)
      }
    }
    if (gate.activeMessageId == null && isEmpty(gate.waiters)) {
      this.outgoingCallGates.delete(chargingStation)
    }
    return detachedWaiters
  }

  private canSendMessage (
    chargingStation: ChargingStation,
    commandName: OCPPCommandName,
    messageType: MessageType,
    requestParams: RequestParams
  ): boolean {
    return (
      ((chargingStation.inUnknownState() ||
        chargingStation.inPendingState() ||
        chargingStation.inRejectedState()) &&
        getEnumStringValue(RequestCommand, commandName) === RequestCommand.BOOT_NOTIFICATION) ||
      (chargingStation.stationInfo?.ocppStrictCompliance === false &&
        chargingStation.inUnknownState()) ||
      chargingStation.inAcceptedState() ||
      (chargingStation.inPendingState() &&
        (requestParams.triggerMessage === true ||
          messageType === MessageType.CALL_RESULT_MESSAGE))
    )
  }

  private createPendingSendOperation (
    chargingStation: ChargingStation,
    messageId: string,
    messagePayload: JsonType | OCPPError,
    messageType: MessageType,
    commandName: OCPPCommandName,
    params: RequestParams,
    responseTimeoutMs: number
  ): PendingSendOperation {
    const messageToSend = this.buildMessageToSend(
      chargingStation,
      messageId,
      messagePayload,
      messageType,
      commandName
    )
    const bufferedResponseBytes =
      messageType === MessageType.CALL_MESSAGE
        ? 0
        : Buffer.byteLength(messageToSend, 'utf8') +
          Math.max(0, params.bufferedResponseRetainedBytes ?? 0)
    let responseCallbackReservation: ReturnType<ChargingStation['reserveBufferedMessageCallbacks']>
    let materialized = false
    let started = false
    let materialize = (_error: OCPPError): void => undefined
    let rejectBeforeSend = (_error: OCPPError, _notifyTransport = true): void => undefined
    let start = (): void => undefined
    const promise = new Promise<ResponseType>((resolve, reject: (reason?: unknown) => void) => {
      let responseTimeout: NodeJS.Timeout | undefined
      let sendTimeout: NodeJS.Timeout | undefined
      let bufferedMessage: string | undefined
      let sendErrorHandled = false
      let sendErrorBuffered = false
      let transportStarted = false
      let terminalResponseHandled = false
      let everTransportAmbiguous = false
      let responseDeliveryNotified = false
      const clearResponseTimeout = (): void => {
        if (responseTimeout != null) {
          clearTimeout(responseTimeout)
          responseTimeout = undefined
        }
      }
      const clearSendTimeout = (): void => {
        if (sendTimeout != null) {
          clearTimeout(sendTimeout)
          sendTimeout = undefined
        }
      }
      const releaseResponseCallbackReservation = (): void => {
        chargingStation.releaseBufferedMessageCallbacks(responseCallbackReservation)
        responseCallbackReservation = undefined
      }
      const prepareTerminalResponse = (): boolean => {
        if (terminalResponseHandled) return false
        terminalResponseHandled = true
        if (messageType === MessageType.CALL_MESSAGE) {
          this.releaseOutgoingCall(chargingStation, messageId)
        }
        clearResponseTimeout()
        clearSendTimeout()
        if (bufferedMessage != null) {
          if (messageType === MessageType.CALL_MESSAGE) {
            chargingStation.removeBufferedRequest(messageId)
          } else {
            chargingStation.removeBufferedMessage(bufferedMessage)
          }
          bufferedMessage = undefined
        }
        return true
      }

      /**
       * Function that will receive the request's response
       * @param payload - The response payload
       * @param requestPayload - The original request payload
       */
      const responseCallback = (payload: JsonType, requestPayload: JsonType): void => {
        if (!prepareTerminalResponse()) return
        chargingStation.recordRequestStatistic(commandName, MessageType.CALL_RESULT_MESSAGE)
        try {
          params.onResponseReceived?.()
        } catch (error: unknown) {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.internalSendMessage: onResponseReceived callback failed for message id '${messageId}':`,
            error
          )
        }
        // The wire response has arrived: remove the correlation entry before
        // asynchronous response-side effects so lifecycle cancellation cannot
        // reject an already-answered request while its handler is still running.
        chargingStation.requests.delete(messageId)
        this.ocppResponseService
          .responseHandler(
            chargingStation,
            requireOCPPCommand(RequestCommand, commandName),
            payload,
            requestPayload
          )
          .then(() => {
            resolve(payload)
            return undefined
          })
          .finally(() => {
            chargingStation.emitChargingStationEvent(ChargingStationEvents.updated)
          })
          .catch(reject)
      }

      /**
       * Function that will receive the request's error response
       * @param ocppError - The OCPP error response
       * @param requestStatistic - Whether to record request statistics
       */
      const errorCallback = (ocppError: OCPPError, requestStatistic = true): void => {
        if (!prepareTerminalResponse()) return
        if (requestStatistic) {
          chargingStation.recordRequestStatistic(commandName, MessageType.CALL_ERROR_MESSAGE)
        }
        logger.error(
          `${chargingStation.logPrefix()} Error occurred at ${getMessageTypeString(
            messageType
          )} command ${commandName} with PDU %j:`,
          messagePayload,
          ocppError
        )
        chargingStation.requests.delete(messageId)
        try {
          params.onError?.(ocppError, requestStatistic)
        } catch (error: unknown) {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.internalSendMessage: onError callback failed for message id '${messageId}':`,
            error
          )
        }
        chargingStation.emitChargingStationEvent(ChargingStationEvents.updated)
        reject(ocppError)
      }

      const shouldBufferOnError = (): boolean =>
        params.skipBufferingOnError === false ||
        (params.bufferOnErrorDuringStationStop === true && chargingStation.isStopping())
      const notifyMessageSent = (): void => {
        if (messageType !== MessageType.CALL_MESSAGE) {
          if (responseDeliveryNotified) return
          responseDeliveryNotified = true
        }
        clearResponseTimeout()
        if (messageType === MessageType.CALL_MESSAGE) {
          responseTimeout = setTimeout(() => {
            errorCallback(
              new OCPPError(
                ErrorType.GENERIC_ERROR,
                `Timeout ${formatDurationMilliSeconds(responseTimeoutMs)} waiting for response to message id '${messageId}'`,
                commandName,
                messagePayload instanceof OCPPError ? messagePayload.details : undefined
              ),
              false
            )
          }, responseTimeoutMs)
        }
        try {
          params.onMessageSent?.()
        } catch (error: unknown) {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.internalSendMessage: onMessageSent callback failed for message id '${messageId}':`,
            error
          )
        }
      }
      const notifyRequestBuffered = (): void => {
        try {
          params.onRequestBuffered?.()
        } catch (error: unknown) {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.internalSendMessage: onRequestBuffered callback failed for message id '${messageId}':`,
            error
          )
        }
      }
      const notifyTransportError = (ocppError: OCPPError, deliveryAmbiguous: boolean): void => {
        try {
          params.onTransportError?.(ocppError, deliveryAmbiguous)
        } catch (error: unknown) {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.internalSendMessage: onTransportError callback failed for message id '${messageId}':`,
            error
          )
        }
      }
      const bufferDeferredMessage = (ocppError: OCPPError, prepend = false): boolean =>
        chargingStation.bufferMessage(
          messageToSend,
          prepend,
          messageType === MessageType.CALL_MESSAGE
            ? undefined
            : {
                onDiscarded: () => {
                  if (everTransportAmbiguous) {
                    notifyMessageSent()
                    resolve(messagePayload)
                    return
                  }
                  try {
                    params.onError?.(ocppError, false)
                  } catch (error: unknown) {
                    logger.error(
                      `${chargingStation.logPrefix()} ${moduleName}.internalSendMessage: onError callback failed for discarded buffered response id '${messageId}':`,
                      error
                    )
                  }
                },
                onSent: notifyMessageSent,
                retainedBytes: bufferedResponseBytes,
              },
          responseCallbackReservation
        )
      const handleSendError = (
        ocppError: OCPPError,
        deliveryAmbiguous: boolean,
        forceBuffer = false
      ): boolean => {
        if (sendErrorHandled) return sendErrorBuffered
        everTransportAmbiguous ||= deliveryAmbiguous
        sendErrorHandled = true
        if (messageType === MessageType.CALL_MESSAGE) {
          this.releaseOutgoingCall(chargingStation, messageId)
          notifyTransportError(ocppError, deliveryAmbiguous)
          if (terminalResponseHandled) {
            clearResponseTimeout()
            clearSendTimeout()
            return false
          }
          if (sendErrorBuffered) {
            clearResponseTimeout()
            clearSendTimeout()
            return true
          }
        }
        clearResponseTimeout()
        clearSendTimeout()
        if (forceBuffer || shouldBufferOnError()) {
          if (!bufferDeferredMessage(ocppError)) {
            bufferedMessage = undefined
            releaseResponseCallbackReservation()
            reject(ocppError)
            return false
          }
          bufferedMessage = messageToSend
          responseCallbackReservation = undefined
          sendErrorBuffered = true
          notifyRequestBuffered()
          if (messageType === MessageType.CALL_MESSAGE) {
            this.setCachedRequest(chargingStation, {
              cancelPendingSend,
              commandName: requireOCPPCommand(RequestCommand, commandName),
              errorCallback,
              messageId,
              messagePayload: messagePayload as JsonType,
              onMessageSent: notifyMessageSent,
              onTransportLost: clearResponseTimeout,
              responseCallback,
              responseTimeoutMs,
            })
          }
        } else if (messageType === MessageType.CALL_MESSAGE) {
          chargingStation.requests.delete(messageId)
        } else {
          releaseResponseCallbackReservation()
        }
        reject(ocppError)
        return sendErrorBuffered
      }
      const forceBufferPendingRequest = (ocppError: OCPPError): boolean => {
        if (!sendErrorHandled) return handleSendError(ocppError, false, true)
        if (terminalResponseHandled) return false
        this.releaseOutgoingCall(chargingStation, messageId)
        clearResponseTimeout()
        clearSendTimeout()
        const bufferedMessageRetained =
          bufferedMessage != null &&
          (messageType === MessageType.CALL_MESSAGE
            ? chargingStation.retainBufferedRequest(messageId)
            : chargingStation.retainBufferedMessage(bufferedMessage))
        if (!bufferedMessageRetained) {
          const wasBuffered = bufferedMessage != null
          if (!bufferDeferredMessage(ocppError, wasBuffered)) return false
          bufferedMessage = messageToSend
        }
        if (!sendErrorBuffered) notifyRequestBuffered()
        sendErrorBuffered = true
        reject(ocppError)
        return true
      }
      materialize = (ocppError: OCPPError): void => {
        if (materialized) return
        materialized = true
        this.unregisterPreSendBufferedCall(chargingStation, messageId)
        forceBufferPendingRequest(ocppError)
      }
      rejectBeforeSend = (ocppError: OCPPError, notifyTransport): void => {
        if (terminalResponseHandled) return
        sendErrorHandled = true
        terminalResponseHandled = true
        this.unregisterPreSendBufferedCall(chargingStation, messageId)
        if (messageType === MessageType.CALL_MESSAGE) {
          this.releaseOutgoingCall(chargingStation, messageId)
          if (notifyTransport) notifyTransportError(ocppError, false)
        }
        clearResponseTimeout()
        clearSendTimeout()
        releaseResponseCallbackReservation()
        reject(ocppError)
      }

      const cancelPendingSend: PendingRequestCancellationCallback | undefined =
        messageType === MessageType.CALL_MESSAGE
          ? (
              ocppError,
              {
                bufferInFlightSend = false,
                handleTransportStartedSend = false,
                preserveRetainableWaiter = true,
              } = {}
            ) => {
              if (params.waitForResponseOnStationStop === true) {
                if (preserveRetainableWaiter && !bufferInFlightSend) return true
                errorCallback(ocppError, false)
                return true
              }
              if (
                !sendErrorHandled &&
                (bufferInFlightSend || (handleTransportStartedSend && transportStarted))
              ) {
                handleSendError(ocppError, transportStarted, false)
                return true
              }
              return params.bufferOnErrorDuringStationStop === true
                ? forceBufferPendingRequest(ocppError)
                : false
            }
          : undefined

      const onResponseDeliveryCancelled = (): void => {
        const cancellationError = new OCPPError(
          ErrorType.GENERIC_ERROR,
          `Response delivery cancelled for message id '${messageId}'`,
          commandName
        )
        if (!transportStarted) {
          rejectBeforeSend(cancellationError, false)
          return
        }
        if (terminalResponseHandled) return
        // Once the response has been handed to the transport, delivery is
        // ambiguous. Preserve its accepted side effects instead of routing
        // it through the definite-unsent rollback path.
        everTransportAmbiguous = true
        sendErrorHandled = true
        terminalResponseHandled = true
        clearResponseTimeout()
        clearSendTimeout()
        releaseResponseCallbackReservation()
        notifyMessageSent()
        resolve(messagePayload)
      }

      const onTransportSendComplete = (error: Error | undefined, beginId: string): void => {
        PerformanceStatistics.endMeasure(commandName, beginId)
        clearSendTimeout()
        if (sendErrorHandled) return
        if (messageType === MessageType.CALL_MESSAGE && !chargingStation.requests.has(messageId)) {
          return
        }
        if (error == null) {
          sendErrorHandled = true
          if (messageType === MessageType.CALL_MESSAGE) {
            this.setCachedRequest(chargingStation, {
              cancelPendingSend,
              commandName: requireOCPPCommand(RequestCommand, commandName),
              errorCallback,
              messageId,
              messagePayload: messagePayload as JsonType,
              onMessageSent: notifyMessageSent,
              onTransportLost: clearResponseTimeout,
              responseCallback,
              responseTimeoutMs,
            })
          }
          logger.debug(
            `${chargingStation.logPrefix()} ${moduleName}.internalSendMessage: >> Command '${commandName}' sent ${getMessageTypeString(
              messageType
            )} payload: ${messageToSend}`
          )
          if (messageType === MessageType.CALL_MESSAGE) {
            notifyMessageSent()
          } else {
            // Resolve response
            releaseResponseCallbackReservation()
            resolve(messagePayload)
            notifyMessageSent()
          }
        } else {
          handleSendError(
            new OCPPError(
              ErrorType.GENERIC_ERROR,
              `WebSocket errored for ${
                shouldBufferOnError() ? '' : 'non '
              }buffered message id '${messageId}' with content '${messageToSend}'`,
              commandName,
              {
                message: error.message,
                name: error.name,
                stack: error.stack,
              }
            ),
            true
          )
        }
      }

      const sendOverWebSocketTransport = (): void => {
        if (!chargingStation.isWebSocketConnectionOpened()) {
          handleSendError(
            new OCPPError(
              ErrorType.GENERIC_ERROR,
              `WebSocket closed for ${
                shouldBufferOnError() ? '' : 'non '
              }buffered message id '${messageId}' with content '${messageToSend}'`,
              commandName,
              messagePayload instanceof OCPPError ? messagePayload.details : undefined
            ),
            false
          )
          return
        }
        const beginId = PerformanceStatistics.beginMeasure(commandName)
        sendTimeout = setTimeout(() => {
          handleSendError(
            new OCPPError(
              ErrorType.GENERIC_ERROR,
              `Timeout ${formatDurationMilliSeconds(
                OCPPConstants.OCPP_WEBSOCKET_TIMEOUT_MS
              )} reached for ${
                shouldBufferOnError() ? '' : 'non '
              }buffered message id '${messageId}' with content '${messageToSend}'`,
              commandName,
              messagePayload instanceof OCPPError ? messagePayload.details : undefined
            ),
            true
          )
        }, OCPPConstants.OCPP_WEBSOCKET_TIMEOUT_MS)
        try {
          transportStarted = true
          chargingStation.wsConnection?.send(messageToSend, (error?: Error) => {
            onTransportSendComplete(error, beginId)
          })
        } catch (error: unknown) {
          PerformanceStatistics.endMeasure(commandName, beginId)
          clearSendTimeout()
          const sendError = ensureError(error)
          handleSendError(
            new OCPPError(
              ErrorType.GENERIC_ERROR,
              `WebSocket errored for ${
                shouldBufferOnError() ? '' : 'non '
              }buffered message id '${messageId}' with content '${messageToSend}'`,
              commandName,
              {
                message: sendError.message,
                name: sendError.name,
                stack: sendError.stack,
              }
            ),
            false
          )
        }
      }

      start = (): void => {
        if (started || materialized) return
        started = true
        if (messageType !== MessageType.CALL_MESSAGE) {
          responseCallbackReservation = chargingStation.reserveBufferedMessageCallbacks(
            bufferedResponseBytes,
            onResponseDeliveryCancelled
          )
          if (responseCallbackReservation == null) {
            rejectBeforeSend(
              new OCPPError(
                ErrorType.GENERIC_ERROR,
                `Response callback capacity exceeded for message id '${messageId}'`,
                commandName
              ),
              false
            )
            return
          }
        }
        chargingStation.recordRequestStatistic(commandName, messageType)
        if (messageType === MessageType.CALL_MESSAGE) {
          this.setCachedRequest(chargingStation, {
            cancelPendingSend,
            commandName: requireOCPPCommand(RequestCommand, commandName),
            errorCallback,
            messageId,
            messagePayload: messagePayload as JsonType,
            onMessageSent: notifyMessageSent,
            onTransportLost: clearResponseTimeout,
            responseCallback,
            responseTimeoutMs,
          })
          this.unregisterPreSendBufferedCall(chargingStation, messageId)
          if (params.bufferWithoutSending === true) {
            handleSendError(
              new OCPPError(
                ErrorType.GENERIC_ERROR,
                `Buffered message id '${messageId}' without sending`,
                commandName,
                messagePayload instanceof OCPPError ? messagePayload.details : undefined
              ),
              false,
              true
            )
            return
          }
        }
        sendOverWebSocketTransport()
      }
    })
    promise.catch(() => undefined)
    return {
      materialize: error => {
        materialize(error)
      },
      get materialized () {
        return materialized
      },
      promise,
      rejectBeforeSend: (error, notifyTransportError) => {
        rejectBeforeSend(error, notifyTransportError)
      },
      start: () => {
        start()
      },
    }
  }

  private getCancellationErrorAfterRequestStart (
    chargingStation: ChargingStation,
    cancellationState: OutgoingCallCancellationState | undefined,
    cancellationGeneration: number,
    requestParams: RequestParams
  ): OCPPError | undefined {
    if (cancellationState == null) return undefined
    const destructiveCancellation =
      cancellationState.destructiveGeneration > cancellationGeneration
    if (
      destructiveCancellation ||
      (cancellationState.generation > cancellationGeneration &&
        !this.retainMessageOnCancellation(chargingStation, requestParams))
    ) {
      return destructiveCancellation
        ? (cancellationState.destructiveError ?? cancellationState.latestError)
        : cancellationState.latestError
    }
    return undefined
  }

  private async internalSendMessage (
    chargingStation: ChargingStation,
    messageId: string,
    messagePayload: JsonType | OCPPError,
    messageType: MessageType,
    commandName: OCPPCommandName,
    params?: RequestParams,
    cancellationGenerationAtRequestStart?: number
  ): Promise<ResponseType> {
    const requestParams: RequestParams = {
      ...defaultRequestParams,
      ...params,
    }
    const responseTimeoutMs =
      requestParams.responseTimeoutMs != null && requestParams.responseTimeoutMs > 0
        ? requestParams.responseTimeoutMs
        : this.getDefaultResponseTimeoutMs(chargingStation)
    const buildInvalidStateError = (): OCPPError =>
      new OCPPError(
        ErrorType.SECURITY_ERROR,
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        `Cannot send command ${commandName} PDU when the charging station is in ${chargingStation.bootNotificationResponse?.status} state on the central server`,
        commandName
      )
    if (!this.canSendMessage(chargingStation, commandName, messageType, requestParams)) {
      throw buildInvalidStateError()
    }

    if (messageType !== MessageType.CALL_MESSAGE) {
      const operation = this.createPendingSendOperation(
        chargingStation,
        messageId,
        messagePayload,
        messageType,
        commandName,
        requestParams,
        responseTimeoutMs
      )
      operation.start()
      return await operation.promise
    }

    const cancellationStateAtStart = this.outgoingCallCancellationStates.get(chargingStation)
    this.throwIfPermanentlyCancelled(
      chargingStation,
      messageId,
      cancellationStateAtStart,
      requestParams
    )
    const cancellationGeneration =
      cancellationGenerationAtRequestStart ?? cancellationStateAtStart?.generation ?? 0
    const operation = this.createPendingSendOperation(
      chargingStation,
      messageId,
      messagePayload,
      messageType,
      commandName,
      requestParams,
      responseTimeoutMs
    )
    if (this.shouldMaterializePreSendCall(requestParams)) {
      this.registerPreSendBufferedCall(chargingStation, messageId, operation)
    }
    try {
      await this.acquireOutgoingCall(
        chargingStation,
        messageId,
        clampToSafeTimerValue(
          clampToSafeTimerValue(OCPPConstants.OCPP_WEBSOCKET_TIMEOUT_MS) +
            clampToSafeTimerValue(responseTimeoutMs)
        ),
        () => this.retainMessageOnCancellation(chargingStation, requestParams)
      )
    } catch (error: unknown) {
      const transportError = this.toTransportError(error, commandName)
      if (operation.materialized) return await operation.promise
      this.unregisterPreSendBufferedCall(chargingStation, messageId)
      operation.rejectBeforeSend(transportError, true)
      return await operation.promise
    }
    if (operation.materialized) return await operation.promise
    const cancellationState = this.outgoingCallCancellationStates.get(chargingStation)
    const cancellationError = this.getCancellationErrorAfterRequestStart(
      chargingStation,
      cancellationState,
      cancellationGeneration,
      requestParams
    )
    if (cancellationError != null) {
      operation.rejectBeforeSend(cancellationError, true)
      return await operation.promise
    }
    if (!this.canSendMessage(chargingStation, commandName, messageType, requestParams)) {
      operation.rejectBeforeSend(buildInvalidStateError(), false)
      return await operation.promise
    }
    operation.start()
    return await operation.promise
  }

  /**
   * Materializes pre-send buffered CALLs detached by cancellation, or discards them on destructive stop.
   * @param chargingStation - Station whose pre-send buffered CALLs are settled
   * @param detachedWaiters - Waiters detached by cancelOutgoingCallWaiters
   * @param cancellationError - Error delivered to materialized CALLs
   * @param discardBufferedRequests - Whether deferred CALL frames are discarded
   * @param preserveRetainableWaiters - Whether graceful-stop CALLs remain queued
   */
  private materializePreSendBufferedCalls (
    chargingStation: ChargingStation,
    detachedWaiters: OutgoingCallWaiter[],
    cancellationError: OCPPError,
    discardBufferedRequests: boolean,
    preserveRetainableWaiters: boolean
  ): void {
    const preSendBufferedCalls = this.preSendBufferedCalls.get(chargingStation)
    if (discardBufferedRequests) {
      preSendBufferedCalls?.clear()
      this.preSendBufferedCalls.delete(chargingStation)
      return
    }
    const activeMessageId = this.outgoingCallGates.get(chargingStation)?.activeMessageId
    if (!preserveRetainableWaiters && activeMessageId != null) {
      preSendBufferedCalls?.get(activeMessageId)?.materialize(cancellationError)
    }
    for (const waiter of detachedWaiters) {
      preSendBufferedCalls?.get(waiter.messageId)?.materialize(cancellationError)
    }
  }

  private registerPreSendBufferedCall (
    chargingStation: ChargingStation,
    messageId: string,
    operation: PendingSendOperation
  ): void {
    let calls = this.preSendBufferedCalls.get(chargingStation)
    if (calls == null) {
      calls = new Map<string, PreSendBufferedCall>()
      this.preSendBufferedCalls.set(chargingStation, calls)
    }
    calls.set(messageId, {
      materialize: error => {
        operation.materialize(error)
      },
      get materialized () {
        return operation.materialized
      },
      messageId,
    })
  }

  private retainMessageOnCancellation (
    chargingStation: ChargingStation,
    requestParams: RequestParams
  ): boolean {
    return chargingStation.isStopping()
      ? requestParams.bufferOnErrorDuringStationStop === true ||
        requestParams.waitForResponseOnStationStop === true
      : requestParams.skipBufferingOnError === false
  }

  private setCachedRequest (
    chargingStation: ChargingStation,
    params: {
      cancelPendingSend?: PendingRequestCancellationCallback
      commandName: IncomingRequestCommand | RequestCommand
      errorCallback: ErrorCallback
      messageId: string
      messagePayload: JsonType
      onMessageSent?: () => void
      onTransportLost?: () => void
      responseCallback: ResponseCallback
      responseTimeoutMs?: number
    }
  ): void {
    chargingStation.requests.set(params.messageId, [
      params.responseCallback,
      params.errorCallback,
      params.commandName,
      params.messagePayload,
      params.cancelPendingSend,
      params.onMessageSent,
      params.onTransportLost,
      params.responseTimeoutMs,
    ])
  }

  private shouldMaterializePreSendCall (requestParams: RequestParams): boolean {
    return (
      requestParams.materializeOnCancellationBeforeSend === true &&
      requestParams.bufferOnErrorDuringStationStop === true
    )
  }

  private throwIfPermanentlyCancelled (
    chargingStation: ChargingStation,
    messageId: string,
    cancellationState: OutgoingCallCancellationState | undefined,
    requestParams: RequestParams
  ): void {
    if (cancellationState?.destructiveError == null) return
    try {
      requestParams.onTransportError?.(cancellationState.destructiveError, false)
    } catch (callbackError: unknown) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.throwIfPermanentlyCancelled: onTransportError callback failed after permanent cancellation for message id '${messageId}':`,
        callbackError
      )
    }
    throw cancellationState.destructiveError
  }

  private toTransportError (error: unknown, commandName: OCPPCommandName): OCPPError {
    return error instanceof OCPPError
      ? error
      : new OCPPError(ErrorType.GENERIC_ERROR, getErrorMessage(error), commandName)
  }

  private unregisterPreSendBufferedCall (chargingStation: ChargingStation, messageId: string): void {
    const calls = this.preSendBufferedCalls.get(chargingStation)
    if (calls == null) return
    calls.delete(messageId)
    if (isEmpty(calls)) this.preSendBufferedCalls.delete(chargingStation)
  }

  /**
   * Bumps the outgoing-call cancellation generation and records the error delivered to pending CALLs.
   * @param chargingStation - Station whose cancellation state is updated
   * @param cancellationError - Error delivered to pending callers
   * @param discardBufferedRequests - Whether buffered requests are destructively discarded
   */
  private updateOutgoingCallCancellationState (
    chargingStation: ChargingStation,
    cancellationError: OCPPError,
    discardBufferedRequests: boolean
  ): void {
    const previousCancellationState = this.outgoingCallCancellationStates.get(chargingStation)
    const cancellationGeneration = (previousCancellationState?.generation ?? 0) + 1
    this.outgoingCallCancellationStates.set(chargingStation, {
      destructiveError: discardBufferedRequests
        ? cancellationError
        : previousCancellationState?.destructiveError,
      destructiveGeneration: discardBufferedRequests
        ? cancellationGeneration
        : (previousCancellationState?.destructiveGeneration ?? 0),
      generation: cancellationGeneration,
      latestError: cancellationError,
    })
  }
}
