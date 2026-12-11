import type { ValidateFunction } from 'ajv'

import { secondsToMilliseconds } from 'date-fns'

import {
  addConfigurationKey,
  type ChargingStation,
  getConfigurationKey,
  hasReservationExpired,
  resetConnectorStatus,
} from '../../../charging-station/index.js'
import {
  AvailabilityType,
  ChargingStationEvents,
  type ConnectorStatus,
  type JsonType,
  OCPP16AuthorizationStatus,
  type OCPP16AuthorizeRequest,
  type OCPP16AuthorizeResponse,
  type OCPP16BootNotificationResponse,
  OCPP16ChargePointStatus,
  type OCPP16IncomingRequestCommand,
  type OCPP16MeterValue,
  type OCPP16MeterValuesRequest,
  type OCPP16MeterValuesResponse,
  OCPP16RequestCommand,
  OCPP16StandardParametersKey,
  type OCPP16StartTransactionRequest,
  type OCPP16StartTransactionResponse,
  type OCPP16StopTransactionRequest,
  type OCPP16StopTransactionResponse,
  OCPPVersion,
  RegistrationStatusEnumType,
  type RequestCommand,
  ReservationTerminationReason,
  type ResponseHandler,
} from '../../../types/index.js'
import {
  Constants,
  convertToInt,
  interruptibleSleep,
  isNotEmptyArray,
  logger,
  sleep,
  truncateId,
} from '../../../utils/index.js'
import {
  restoreConnectorStatus,
  sendAndSetConnectorStatus,
  sendPostTransactionStatus,
} from '../OCPPConnectorStatusOperations.js'
import { OCPPResponseService } from '../OCPPResponseService.js'
import { createPayloadValidatorMap, isRequestCommandSupported } from '../OCPPServiceUtils.js'
import { OCPP16ServiceUtils } from './OCPP16ServiceUtils.js'

const moduleName = 'OCPP16ResponseService'

const decrementPowerDivider = (chargingStation: ChargingStation): void => {
  if (chargingStation.stationInfo?.powerSharedByConnectors === true) {
    if (chargingStation.powerDivider != null && chargingStation.powerDivider > 0) {
      --chargingStation.powerDivider
    } else {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStopTransaction: powerDivider is ${
          chargingStation.powerDivider?.toString() ?? 'undefined'
        }, cannot decrement`
      )
    }
  }
}

const finalizeTransactionConnectorStatus = (
  chargingStation: ChargingStation,
  connectorStatus: ConnectorStatus | undefined,
  requestPayload: OCPP16StopTransactionRequest
): void => {
  // resetConnectorStatus deletes transactionId (Helpers.ts:508). Destroy the
  // coherent session using requestPayload.transactionId, which is always
  // present in the StopTransaction request and unaffected by the reset.
  resetConnectorStatus(connectorStatus)
  chargingStation.destroyCoherentSession(requestPayload.transactionId)
  if (connectorStatus != null) {
    connectorStatus.locked = false
  }
}

const applyConnectorStatusAfterTransactionStop = (
  chargingStation: ChargingStation,
  connectorStatus: ConnectorStatus | undefined
): void => {
  if (connectorStatus != null) {
    connectorStatus.status =
      chargingStation.isChargingStationAvailable() &&
      connectorStatus.availability === AvailabilityType.Operative
        ? OCPP16ChargePointStatus.Available
        : OCPP16ChargePointStatus.Unavailable
  }
}

const sendOutOfOrderEndMeterValues = async (
  chargingStation: ChargingStation,
  transactionConnectorId: number,
  requestPayload: OCPP16StopTransactionRequest
): Promise<void> => {
  if (
    chargingStation.stationInfo?.beginEndMeterValues === true &&
    chargingStation.stationInfo.ocppStrictCompliance === false &&
    chargingStation.stationInfo.outOfOrderEndMeterValues === true
  ) {
    const endMeterValue = OCPP16ServiceUtils.buildTransactionEndMeterValue(
      chargingStation,
      transactionConnectorId,
      requestPayload.meterStop
    )
    if (isNotEmptyArray(endMeterValue.sampledValue)) {
      await chargingStation.ocppRequestService.requestHandler<
        OCPP16MeterValuesRequest,
        OCPP16MeterValuesResponse
      >(chargingStation, OCPP16RequestCommand.METER_VALUES, {
        connectorId: transactionConnectorId,
        meterValue: [endMeterValue],
        transactionId: requestPayload.transactionId,
      })
    }
  }
}

// Returns true when the station is stopping, aborted or already stopped: the
// caller then returns without sending the post-transaction status or the
// final log. Otherwise the post-transaction status is sent and the caller
// continues to the final log.
const handlePostTransactionDelay = async (
  chargingStation: ChargingStation,
  transactionConnectorId: number,
  transactionConnectorStatus: ConnectorStatus | undefined,
  requestPayload: OCPP16StopTransactionRequest,
  lifecycleAbortSignal: AbortSignal | undefined,
  postTransactionDelay: number
): Promise<boolean> => {
  decrementPowerDivider(chargingStation)
  // Send Finishing status if not already set (idempotency guard)
  if (transactionConnectorStatus?.status !== OCPP16ChargePointStatus.Finishing) {
    await sendAndSetConnectorStatus(chargingStation, {
      connectorId: transactionConnectorId,
      status: OCPP16ChargePointStatus.Finishing,
    })
  }
  OCPP16ServiceUtils.stopUpdatedMeterValues(chargingStation, transactionConnectorId)
  if (transactionConnectorStatus != null) {
    delete transactionConnectorStatus.transactionId
  }
  // Destroy the coherent session BEFORE sleeping so an intervening
  // stop cannot leak it. `destroyCoherentSession` is idempotent so a
  // subsequent call from `finalizeTransactionConnectorStatus` post-sleep
  // is a no-op.
  chargingStation.destroyCoherentSession(requestPayload.transactionId)
  if (!chargingStation.isStopping()) {
    if (lifecycleAbortSignal == null) {
      await sleep(secondsToMilliseconds(postTransactionDelay))
    } else {
      await interruptibleSleep(secondsToMilliseconds(postTransactionDelay), lifecycleAbortSignal)
    }
  }
  finalizeTransactionConnectorStatus(chargingStation, transactionConnectorStatus, requestPayload)
  if (
    chargingStation.isStopping() ||
    lifecycleAbortSignal?.aborted === true ||
    !chargingStation.started
  ) {
    applyConnectorStatusAfterTransactionStop(chargingStation, transactionConnectorStatus)
    return true
  }
  await sendPostTransactionStatus(chargingStation, transactionConnectorId)
  return false
}

/**
 * OCPP 1.6 Response Service - handles and processes all outgoing request responses
 * from the Charging Station (CP) to the Central System (CS) using OCPP 1.6 protocol.
 *
 * This service class is responsible for:
 * - **Response Reception**: Receiving responses to requests sent from the Charging Station
 * - **Payload Validation**: Validating response payloads against OCPP 1.6 JSON schemas
 * - **Response Processing**: Processing Central System responses and updating station state
 * - **Error Handling**: Managing response errors and protocol-level exceptions
 * - **State Synchronization**: Ensuring charging station state reflects Central System responses
 *
 * Supported OCPP 1.6 Response Types:
 * - **Authentication**: Authorize responses with authorization status updates
 * - **Transaction Management**: StartTransaction, StopTransaction response handling
 * - **Status Updates**: BootNotification, StatusNotification, MeterValues responses
 * - **Configuration**: Responses to configuration queries and updates
 * - **Heartbeat**: Heartbeat response processing for connection maintenance
 * - **Data Transfer**: Custom data transfer response handling
 *
 * Architecture Pattern:
 * This class extends OCPPResponseService and implements OCPP 1.6-specific response
 * processing logic. It follows a handler mapping pattern where each response type
 * is processed by dedicated handler methods that manage charging station state updates.
 *
 * Response Validation Workflow:
 * 1. Response received from Central System for the corresponding request
 * 2. Response payload validated against OCPP 1.6 JSON schema
 * 3. Response routed to appropriate handler based on original request type
 * 4. Charging station state updated based on response content
 * 5. Any follow-up actions triggered (transactions, status changes, etc.)
 * @see {@link validateResponsePayload} Response payload validation method
 * @see {@link handleResponse} Response processing methods
 */

export class OCPP16ResponseService extends OCPPResponseService {
  public incomingRequestResponsePayloadValidateFunctions: Map<
    OCPP16IncomingRequestCommand,
    ValidateFunction<JsonType>
  >

  protected readonly bootNotificationRequestCommand = OCPP16RequestCommand.BOOT_NOTIFICATION
  protected readonly csmsName = 'Central System'
  protected readonly moduleName = moduleName

  protected payloadValidatorFunctions: Map<OCPP16RequestCommand, ValidateFunction<JsonType>>

  protected readonly responseHandlers: Map<RequestCommand, ResponseHandler>

  /**
   * Constructs an OCPP 1.6 Response Service instance with response handlers and validators.
   */
  public constructor () {
    super(OCPPVersion.VERSION_16)
    this.responseHandlers = new Map<RequestCommand, ResponseHandler>([
      [
        OCPP16RequestCommand.AUTHORIZE,
        this.toResponseHandler(this.handleResponseAuthorize.bind(this)),
      ],
      [
        OCPP16RequestCommand.BOOT_NOTIFICATION,
        this.toResponseHandler(this.handleResponseBootNotification.bind(this)),
      ],
      [OCPP16RequestCommand.DATA_TRANSFER, this.emptyResponseHandler],
      [
        OCPP16RequestCommand.DIAGNOSTICS_STATUS_NOTIFICATION,
        this.toResponseHandler(this.emptyResponseHandler.bind(this)),
      ],
      [OCPP16RequestCommand.FIRMWARE_STATUS_NOTIFICATION, this.emptyResponseHandler],
      [OCPP16RequestCommand.HEARTBEAT, this.emptyResponseHandler],
      [OCPP16RequestCommand.METER_VALUES, this.emptyResponseHandler],
      [
        OCPP16RequestCommand.START_TRANSACTION,
        this.toResponseHandler(this.handleResponseStartTransaction.bind(this)),
      ],
      [
        OCPP16RequestCommand.STATUS_NOTIFICATION,
        this.toResponseHandler(this.emptyResponseHandler.bind(this)),
      ],
      [
        OCPP16RequestCommand.STOP_TRANSACTION,
        this.toResponseHandler(this.handleResponseStopTransaction.bind(this)),
      ],
    ])
    this.payloadValidatorFunctions = createPayloadValidatorMap(
      OCPP16ServiceUtils.createResponsePayloadConfigs(),
      OCPP16ServiceUtils.createPayloadOptions(moduleName, 'constructor'),
      this.ajv
    )
    this.incomingRequestResponsePayloadValidateFunctions = createPayloadValidatorMap(
      OCPP16ServiceUtils.createIncomingRequestResponsePayloadConfigs(),
      OCPP16ServiceUtils.createPayloadOptions(moduleName, 'constructor'),
      this.ajvIncomingRequest
    )
  }

  /**
   * Checks whether the given request command is supported by the charging station.
   * @param chargingStation - Target charging station
   * @param commandName - Request command to check
   * @returns Whether the command is supported
   */
  protected isRequestCommandSupported (
    chargingStation: ChargingStation,
    commandName: RequestCommand
  ): boolean {
    return isRequestCommandSupported(chargingStation, commandName)
  }

  private async finalizeTransactionStart (
    chargingStation: ChargingStation,
    transactionBeginMeterValue: OCPP16MeterValue,
    payload: OCPP16StartTransactionResponse,
    requestPayload: OCPP16StartTransactionRequest
  ): Promise<void> {
    const connectorId = requestPayload.connectorId
    // Whitepaper §3.3.4 composition: send only when the built begin
    // MeterValue carries at least one SampledValue. When
    // `StartTxnSampledData` is set, `buildTransactionBeginMeterValue`
    // uses it; when absent it falls back to `MeterValuesSampledData`.
    // Both empty ⇒ no send (avoids empty sampledValue array in
    // `MeterValues.req`).
    if (
      chargingStation.stationInfo?.beginEndMeterValues === true &&
      isNotEmptyArray(transactionBeginMeterValue.sampledValue)
    ) {
      await chargingStation.ocppRequestService.requestHandler<
        OCPP16MeterValuesRequest,
        OCPP16MeterValuesResponse
      >(chargingStation, OCPP16RequestCommand.METER_VALUES, {
        connectorId,
        meterValue: [transactionBeginMeterValue],
        transactionId: payload.transactionId,
      } satisfies OCPP16MeterValuesRequest)
    }
    await sendAndSetConnectorStatus(chargingStation, {
      connectorId,
      status: OCPP16ChargePointStatus.Charging,
    })
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Transaction with id ${payload.transactionId.toString()} STARTED on ${
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        chargingStation.stationInfo?.chargingStationId
      }#${connectorId.toString()} for idTag '${truncateId(requestPayload.idTag)}'`
    )
    if (chargingStation.stationInfo?.powerSharedByConnectors === true) {
      if (chargingStation.powerDivider != null) {
        ++chargingStation.powerDivider
      } else {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: powerDivider is undefined, cannot increment`
        )
      }
    }
    const configuredMeterValueSampleInterval = getConfigurationKey(
      chargingStation,
      OCPP16StandardParametersKey.MeterValueSampleInterval
    )
    OCPP16ServiceUtils.startUpdatedMeterValues(
      chargingStation,
      connectorId,
      configuredMeterValueSampleInterval != null
        ? secondsToMilliseconds(convertToInt(configuredMeterValueSampleInterval.value))
        : Constants.DEFAULT_METER_VALUES_INTERVAL_MS
    )
  }

  private findOtherConnectorStartedTransaction (
    chargingStation: ChargingStation,
    connectorId: number
  ): undefined | { connectorId: number; evseId: number; transactionIdTag: string | undefined } {
    if (!chargingStation.hasEvses) {
      return undefined
    }
    for (const { evseId, evseStatus } of chargingStation.iterateEvses()) {
      if (evseStatus.connectors.size > 1) {
        for (const [id, status] of evseStatus.connectors) {
          if (id !== connectorId && status.transactionStarted === true) {
            return { connectorId: id, evseId, transactionIdTag: status.transactionIdTag }
          }
        }
      }
    }
    return undefined
  }

  private handleReservedTransactionStart (
    chargingStation: ChargingStation,
    payload: OCPP16StartTransactionResponse,
    requestPayload: OCPP16StartTransactionRequest
  ): Promise<void> | undefined {
    if (requestPayload.reservationId == null) {
      return
    }
    const reservation = chargingStation.getReservationBy(
      'reservationId',
      requestPayload.reservationId
    )
    if (reservation == null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Reserved transaction ${payload.transactionId.toString()} started with unknown reservation ${requestPayload.reservationId.toString()}`
      )
      return
    }
    if (reservation.idTag !== requestPayload.idTag) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Reserved transaction ${payload.transactionId.toString()} started with a different idTag '${truncateId(
          requestPayload.idTag
        )}' than the reservation one '${truncateId(reservation.idTag)}'`
      )
    }
    if (hasReservationExpired(reservation)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Reserved transaction ${payload.transactionId.toString()} started with expired reservation ${requestPayload.reservationId.toString()} (expiry date: ${reservation.expiryDate.toISOString()}))`
      )
    }
    return chargingStation.removeReservation(
      reservation,
      ReservationTerminationReason.TRANSACTION_STARTED
    )
  }

  private handleResponseAuthorize (
    chargingStation: ChargingStation,
    payload: OCPP16AuthorizeResponse,
    requestPayload: OCPP16AuthorizeRequest
  ): void {
    let authorizeConnectorId: number | undefined
    for (const { connectorId, connectorStatus } of chargingStation.iterateConnectors(true)) {
      if (connectorStatus.authorizeIdTag === requestPayload.idTag) {
        authorizeConnectorId = connectorId
        break
      }
    }
    if (authorizeConnectorId != null) {
      const authorizeConnectorStatus = chargingStation.getConnectorStatus(authorizeConnectorId)
      if (authorizeConnectorStatus != null) {
        if (payload.idTagInfo.status === OCPP16AuthorizationStatus.ACCEPTED) {
          authorizeConnectorStatus.idTagAuthorized = true
          logger.debug(
            `${chargingStation.logPrefix()} ${moduleName}.handleResponseAuthorize: idTag '${truncateId(
              requestPayload.idTag
            )}' accepted on connector id ${authorizeConnectorId.toString()}`
          )
        } else {
          authorizeConnectorStatus.idTagAuthorized = false
          delete authorizeConnectorStatus.authorizeIdTag
          logger.debug(
            `${chargingStation.logPrefix()} ${moduleName}.handleResponseAuthorize: idTag '${truncateId(
              requestPayload.idTag
            )}' rejected with status '${payload.idTagInfo.status}'`
          )
        }
      }
    } else {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseAuthorize: idTag '${truncateId(
          requestPayload.idTag
        )}' has no authorize request pending`
      )
    }
    OCPP16ServiceUtils.updateAuthorizationCache(
      chargingStation,
      requestPayload.idTag,
      payload.idTagInfo
    )
  }

  private handleResponseBootNotification (
    chargingStation: ChargingStation,
    payload: OCPP16BootNotificationResponse
  ): void {
    if (Object.values(RegistrationStatusEnumType).includes(payload.status)) {
      chargingStation.bootNotificationResponse = payload
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (payload.interval != null) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.handleResponseBootNotification: Setting HeartbeatInterval to ${payload.interval.toString()}s`
        )
        addConfigurationKey(
          chargingStation,
          OCPP16StandardParametersKey.HeartbeatInterval,
          payload.interval.toString(),
          {},
          { overwrite: true, save: true }
        )
        addConfigurationKey(
          chargingStation,
          OCPP16StandardParametersKey.HeartBeatInterval,
          payload.interval.toString(),
          { visible: false },
          { overwrite: true, save: true }
        )
      }
      if (chargingStation.inAcceptedState()) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.handleResponseBootNotification: Emitting '${RegistrationStatusEnumType.ACCEPTED}' event`
        )
        chargingStation.emitChargingStationEvent(ChargingStationEvents.accepted)
      } else if (chargingStation.inPendingState()) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.handleResponseBootNotification: Emitting '${RegistrationStatusEnumType.PENDING}' event`
        )
        chargingStation.emitChargingStationEvent(ChargingStationEvents.pending)
      } else if (chargingStation.inRejectedState()) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.handleResponseBootNotification: Emitting '${RegistrationStatusEnumType.REJECTED}' event`
        )
        chargingStation.emitChargingStationEvent(ChargingStationEvents.rejected)
      }
      const logMsg = `${chargingStation.logPrefix()} ${moduleName}.handleResponseBootNotification: Charging station in '${
        payload.status
      }' state on the Central System`
      payload.status === RegistrationStatusEnumType.REJECTED
        ? logger.warn(logMsg)
        : logger.info(logMsg)
    } else {
      delete chargingStation.bootNotificationResponse
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseBootNotification: Charging station boot notification response received: %j with undefined registration status`,
        payload
      )
    }
  }

  private async handleResponseStartTransaction (
    chargingStation: ChargingStation,
    payload: OCPP16StartTransactionResponse,
    requestPayload: OCPP16StartTransactionRequest
  ): Promise<void> {
    const { connectorId } = requestPayload
    const validation = this.validateStartTransactionRequest(
      chargingStation,
      connectorId,
      requestPayload
    )
    if (!validation.valid) {
      if (validation.reset) {
        await this.resetConnectorOnStartTransactionError(chargingStation, connectorId)
      }
      return
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (
      connectorStatus?.status !== OCPP16ChargePointStatus.Available &&
      connectorStatus?.status !== OCPP16ChargePointStatus.Preparing
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction on connector id ${connectorId.toString()} with status ${
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          connectorStatus?.status
        }`
      )
      return
    }
    if (!Number.isSafeInteger(payload.transactionId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction on connector id ${connectorId.toString()} with a non integer transaction id ${payload.transactionId.toString()}, converting to integer`
      )
      payload.transactionId = convertToInt(payload.transactionId)
    }

    const idTokenAccepted = payload.idTagInfo.status === OCPP16AuthorizationStatus.ACCEPTED
    const forceTransactionOnInvalidIdToken =
      chargingStation.stationInfo?.forceTransactionOnInvalidIdToken === true
    if (!idTokenAccepted) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Starting transaction with id ${payload.transactionId.toString()} REJECTED on ${
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          chargingStation.stationInfo?.chargingStationId
        }#${connectorId.toString()} with status '${payload.idTagInfo.status}', idTag '${truncateId(
          requestPayload.idTag
        )}'${
          OCPP16ServiceUtils.hasReservation(chargingStation, connectorId, requestPayload.idTag)
            ? // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
              `, reservationId '${requestPayload.reservationId?.toString()}'`
            : ''
        }`
      )
      if (forceTransactionOnInvalidIdToken) {
        logger.warn(
          `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Forcing transaction id ${payload.transactionId.toString()} on connector id ${connectorId.toString()} despite idTagInfo status '${payload.idTagInfo.status}' per forceTransactionOnInvalidIdToken=true`
        )
      }
    }
    if (idTokenAccepted || forceTransactionOnInvalidIdToken) {
      connectorStatus.transactionStarted = true
      connectorStatus.transactionStart = requestPayload.timestamp
      connectorStatus.transactionId = payload.transactionId
      connectorStatus.transactionIdTag = requestPayload.idTag
      connectorStatus.transactionEnergyActiveImportRegisterValue = 0
      connectorStatus.locked = true
      chargingStation.createCoherentSession(payload.transactionId, connectorId)
      // Session must exist before buildTransactionBeginMeterValue so the
      // coherent-mode branch inside it can route through buildMeterValue.
      // No-op when coherent mode is off or the EV profile pool is absent.
      const transactionBeginMeterValue = OCPP16ServiceUtils.buildTransactionBeginMeterValue(
        chargingStation,
        connectorId,
        requestPayload.meterStart
      )
      connectorStatus.transactionBeginMeterValue = transactionBeginMeterValue
      const reservationRemoval = this.handleReservedTransactionStart(
        chargingStation,
        payload,
        requestPayload
      )
      if (reservationRemoval != null) {
        await reservationRemoval
      }
      await this.finalizeTransactionStart(
        chargingStation,
        transactionBeginMeterValue,
        payload,
        requestPayload
      )
    } else {
      await this.resetConnectorOnStartTransactionError(chargingStation, connectorId)
    }
    OCPP16ServiceUtils.updateAuthorizationCache(
      chargingStation,
      requestPayload.idTag,
      payload.idTagInfo
    )
  }

  private async handleResponseStopTransaction (
    chargingStation: ChargingStation,
    payload: OCPP16StopTransactionResponse,
    requestPayload: OCPP16StopTransactionRequest
  ): Promise<void> {
    const lifecycleAbortSignal = (chargingStation as { lifecycleAbortSignal?: AbortSignal })
      .lifecycleAbortSignal
    const transactionConnectorId = chargingStation.getConnectorIdByTransactionId(
      requestPayload.transactionId
    )
    const transactionConnectorStatus =
      transactionConnectorId != null
        ? chargingStation.getConnectorStatus(transactionConnectorId)
        : undefined
    const transactionIdTag = requestPayload.idTag ?? transactionConnectorStatus?.transactionIdTag
    if (payload.idTagInfo != null && transactionIdTag != null) {
      OCPP16ServiceUtils.updateAuthorizationCache(
        chargingStation,
        transactionIdTag,
        payload.idTagInfo
      )
    }
    if (transactionConnectorId == null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStopTransaction: Trying to stop a non-existent transaction with id ${requestPayload.transactionId.toString()}`
      )
      // Destroy any lingering coherent session on this transaction so the
      // Map does not leak entries when the connector-side state has already
      // been reset.
      chargingStation.destroyCoherentSession(requestPayload.transactionId)
      return
    }
    await sendOutOfOrderEndMeterValues(chargingStation, transactionConnectorId, requestPayload)
    const postTransactionDelay = chargingStation.stationInfo?.postTransactionDelay ?? 0
    if (chargingStation.isStopping()) {
      decrementPowerDivider(chargingStation)
      OCPP16ServiceUtils.stopUpdatedMeterValues(chargingStation, transactionConnectorId)
      finalizeTransactionConnectorStatus(
        chargingStation,
        transactionConnectorStatus,
        requestPayload
      )
      applyConnectorStatusAfterTransactionStop(chargingStation, transactionConnectorStatus)
      return
    }
    if (postTransactionDelay > 0) {
      if (
        await handlePostTransactionDelay(
          chargingStation,
          transactionConnectorId,
          transactionConnectorStatus,
          requestPayload,
          lifecycleAbortSignal,
          postTransactionDelay
        )
      ) {
        return
      }
    } else {
      await sendPostTransactionStatus(chargingStation, transactionConnectorId)
      decrementPowerDivider(chargingStation)
      finalizeTransactionConnectorStatus(
        chargingStation,
        transactionConnectorStatus,
        requestPayload
      )
      OCPP16ServiceUtils.stopUpdatedMeterValues(chargingStation, transactionConnectorId)
    }
    const logMsg = `${chargingStation.logPrefix()} ${moduleName}.handleResponseStopTransaction: Transaction with id ${requestPayload.transactionId.toString()} STOPPED on ${
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      chargingStation.stationInfo?.chargingStationId
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
    }#${transactionConnectorId.toString()} with status '${payload.idTagInfo?.status}'`
    if (
      payload.idTagInfo == null ||
      payload.idTagInfo.status === OCPP16AuthorizationStatus.ACCEPTED
    ) {
      logger.info(logMsg)
    } else {
      logger.warn(logMsg)
    }
  }

  private async resetConnectorOnStartTransactionError (
    chargingStation: ChargingStation,
    connectorId: number
  ): Promise<void> {
    OCPP16ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId)
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    // Snapshot transactionId BEFORE resetConnectorStatus deletes it.
    const txId = connectorStatus?.transactionId
    resetConnectorStatus(connectorStatus)
    chargingStation.destroyCoherentSession(txId)
    await restoreConnectorStatus(chargingStation, connectorId, connectorStatus)
  }

  private validateStartTransactionRequest (
    chargingStation: ChargingStation,
    connectorId: number,
    requestPayload: OCPP16StartTransactionRequest
  ): { reset: boolean; valid: boolean } {
    if (connectorId === 0 || !chargingStation.hasConnector(connectorId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction on a non-existent connector id ${connectorId.toString()}`
      )
      return { reset: false, valid: false }
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (
      connectorStatus?.transactionRemoteStarted === true &&
      chargingStation.getAuthorizeRemoteTxRequests() &&
      chargingStation.getLocalAuthListEnabled() &&
      chargingStation.hasIdTags() &&
      connectorStatus.idTagLocalAuthorized === false
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction with a not local authorized idTag '${truncateId(
          connectorStatus.localAuthorizeIdTag ?? ''
        )}' on connector id ${connectorId.toString()}`
      )
      return { reset: true, valid: false }
    }
    if (
      connectorStatus?.transactionRemoteStarted === true &&
      chargingStation.getAuthorizeRemoteTxRequests() &&
      chargingStation.stationInfo?.remoteAuthorization === true &&
      connectorStatus.idTagLocalAuthorized === false &&
      connectorStatus.idTagAuthorized === false
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction with a not authorized idTag '${truncateId(
          connectorStatus.authorizeIdTag ?? ''
        )}' on connector id ${connectorId.toString()}`
      )
      return { reset: true, valid: false }
    }
    if (
      connectorStatus?.idTagAuthorized === true &&
      connectorStatus.authorizeIdTag != null &&
      connectorStatus.authorizeIdTag !== requestPayload.idTag
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction with an idTag '${truncateId(
          requestPayload.idTag
        )}' different from the authorize request one '${truncateId(
          connectorStatus.authorizeIdTag ?? ''
        )}' on connector id ${connectorId.toString()}`
      )
      return { reset: true, valid: false }
    }
    if (
      connectorStatus?.idTagLocalAuthorized === true &&
      connectorStatus.localAuthorizeIdTag != null &&
      connectorStatus.localAuthorizeIdTag !== requestPayload.idTag
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction with an idTag '${truncateId(
          requestPayload.idTag
        )}' different from the local authorized one '${truncateId(
          connectorStatus.localAuthorizeIdTag ?? ''
        )}' on connector id ${connectorId.toString()}`
      )
      return { reset: true, valid: false }
    }
    if (connectorStatus?.transactionStarted === true) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction on an already used connector id ${connectorId.toString()} by idTag '${truncateId(
          connectorStatus.transactionIdTag ?? ''
        )}'`
      )
      return { reset: false, valid: false }
    }
    const otherStartedTransaction = this.findOtherConnectorStartedTransaction(
      chargingStation,
      connectorId
    )
    if (otherStartedTransaction != null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseStartTransaction: Trying to start a transaction on an already used evse id ${otherStartedTransaction.evseId.toString()} by connector id ${otherStartedTransaction.connectorId.toString()} with idTag '${truncateId(
          otherStartedTransaction.transactionIdTag ?? ''
        )}'`
      )
      return { reset: true, valid: false }
    }
    return { reset: false, valid: true }
  }
}
