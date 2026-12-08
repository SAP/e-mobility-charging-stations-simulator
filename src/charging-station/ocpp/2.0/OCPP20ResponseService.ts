import type { ValidateFunction } from 'ajv'

import {
  addConfigurationKey,
  buildConfigKey,
  type ChargingStation,
  hasQueuedEndedTransactionEvent,
  shiftBoundedTransactionEvent,
} from '../../../charging-station/index.js'
import {
  ChargingStationEvents,
  type ConnectorStatus,
  ConnectorStatusEnum,
  GenericStatus,
  type JsonType,
  OCPP20AuthorizationStatusEnumType,
  type OCPP20AuthorizeRequest,
  type OCPP20AuthorizeResponse,
  type OCPP20BootNotificationResponse,
  OCPP20ComponentName,
  type OCPP20DataTransferResponse,
  type OCPP20FirmwareStatusNotificationResponse,
  type OCPP20Get15118EVCertificateResponse,
  type OCPP20GetCertificateStatusResponse,
  type OCPP20HeartbeatResponse,
  type OCPP20IdTokenInfoType,
  type OCPP20IncomingRequestCommand,
  type OCPP20LogStatusNotificationResponse,
  type OCPP20MeterValuesResponse,
  type OCPP20NotifyCustomerInformationResponse,
  type OCPP20NotifyReportResponse,
  OCPP20OptionalVariableName,
  OCPP20RequestCommand,
  type OCPP20SecurityEventNotificationResponse,
  type OCPP20SignCertificateRequest,
  type OCPP20SignCertificateResponse,
  type OCPP20StatusNotificationResponse,
  OCPP20TransactionEventEnumType,
  type OCPP20TransactionEventRequest,
  type OCPP20TransactionEventResponse,
  OCPPVersion,
  RegistrationStatusEnumType,
  type RequestCommand,
  type ResponseHandler,
} from '../../../types/index.js'
import { convertToDate, logger } from '../../../utils/index.js'
import { sendAndSetConnectorStatus } from '../OCPPConnectorStatusOperations.js'
import { OCPPResponseService } from '../OCPPResponseService.js'
import { createPayloadValidatorMap, isRequestCommandSupported } from '../OCPPServiceUtils.js'
import { OCPP20IncomingRequestService } from './OCPP20IncomingRequestService.js'
import { isTransactionEnding, OCPP20ServiceUtils } from './OCPP20ServiceUtils.js'
const moduleName = 'OCPP20ResponseService'

/**
 * Connector and transaction state resolved once from the TransactionEvent
 * response, shared by the eventType handlers and the idTokenInfo handler.
 */
interface TransactionEventResponseState {
  connectorId: number | undefined
  connectorStatus: ConnectorStatus | undefined
  evseId: number | undefined
  replayedTransactionEvent: boolean
  transactionEnding: boolean
}

/**
 * OCPP 2.0.1 Response Service - handles and processes all outgoing request responses
 * from the Charging Station to the Central System Management System (CSMS) using OCPP 2.0.1 protocol.
 *
 * This service class is responsible for:
 * - **Response Reception**: Receiving responses to requests sent from the Charging Station
 * - **Payload Validation**: Validating response payloads against OCPP 2.0.1 JSON schemas
 * - **Response Processing**: Processing CSMS responses and updating station state
 * - **Variable Management**: Handling variable-based configuration responses
 * - **Enhanced State Management**: Managing OCPP 2.0.1 advanced state and feature coordination
 *
 * Supported OCPP 2.0.1 Response Types:
 * - **Authentication**: Authorize responses with enhanced authorization mechanisms
 * - **Transaction Management**: TransactionEvent responses for flexible transaction handling
 * - **Status Updates**: BootNotification, StatusNotification, NotifyReport responses
 * - **Variable Operations**: Responses to GetVariables, SetVariables operations
 * - **Security**: Responses to security-related operations and certificate management
 * - **Heartbeat**: Enhanced heartbeat response processing with additional metadata
 *
 * Key OCPP 2.0.1 Features:
 * - **Variable Model Integration**: Seamless integration with OCPP 2.0.1 variable system
 * - **Enhanced Transaction Model**: Support for flexible transaction event handling
 * - **Security Framework**: Advanced security response processing and validation
 * - **Rich Data Model**: Support for complex data structures and enhanced messaging
 * - **Backward Compatibility**: Maintains compatibility concepts while extending functionality
 *
 * Architecture Pattern:
 * This class extends OCPPResponseService and implements OCPP 2.0.1-specific response
 * processing logic. It works closely with OCPP20VariableManager and other OCPP 2.0.1
 * components to provide comprehensive protocol support with enhanced features.
 *
 * Response Validation Workflow:
 * 1. Response received from CSMS for the corresponding request
 * 2. Response payload validated against OCPP 2.0.1 JSON schema
 * 3. Response routed to appropriate handler based on original request type
 * 4. Charging station state and variable model updated based on response content
 * 5. Enhanced follow-up actions triggered based on OCPP 2.0.1 capabilities
 * @see {@link validateResponsePayload} Response payload validation method
 * @see {@link handleResponse} Response processing methods
 * @see {@link OCPP20VariableManager} Variable management integration
 */

export class OCPP20ResponseService extends OCPPResponseService {
  public incomingRequestResponsePayloadValidateFunctions: Map<
    OCPP20IncomingRequestCommand,
    ValidateFunction<JsonType>
  >

  protected readonly bootNotificationRequestCommand = OCPP20RequestCommand.BOOT_NOTIFICATION
  protected readonly csmsName = 'CSMS'
  protected readonly moduleName = moduleName

  protected payloadValidatorFunctions: Map<OCPP20RequestCommand, ValidateFunction<JsonType>>

  protected readonly responseHandlers: Map<RequestCommand, ResponseHandler>

  public constructor () {
    super(OCPPVersion.VERSION_201)
    this.responseHandlers = new Map<RequestCommand, ResponseHandler>([
      [
        OCPP20RequestCommand.AUTHORIZE,
        this.toResponseHandler(this.handleResponseAuthorize.bind(this)),
      ],
      [
        OCPP20RequestCommand.BOOT_NOTIFICATION,
        this.toResponseHandler(this.handleResponseBootNotification.bind(this)),
      ],
      [
        OCPP20RequestCommand.DATA_TRANSFER,
        this.toResponseHandler(this.handleResponseDataTransfer.bind(this)),
      ],
      [
        OCPP20RequestCommand.FIRMWARE_STATUS_NOTIFICATION,
        this.toResponseHandler(this.handleResponseFirmwareStatusNotification.bind(this)),
      ],
      [
        OCPP20RequestCommand.GET_15118_EV_CERTIFICATE,
        this.toResponseHandler(this.handleResponseGet15118EVCertificate.bind(this)),
      ],
      [
        OCPP20RequestCommand.GET_CERTIFICATE_STATUS,
        this.toResponseHandler(this.handleResponseGetCertificateStatus.bind(this)),
      ],
      [
        OCPP20RequestCommand.HEARTBEAT,
        this.toResponseHandler(this.handleResponseHeartbeat.bind(this)),
      ],
      [
        OCPP20RequestCommand.LOG_STATUS_NOTIFICATION,
        this.toResponseHandler(this.handleResponseLogStatusNotification.bind(this)),
      ],
      [
        OCPP20RequestCommand.METER_VALUES,
        this.toResponseHandler(this.handleResponseMeterValues.bind(this)),
      ],
      [
        OCPP20RequestCommand.NOTIFY_CUSTOMER_INFORMATION,
        this.toResponseHandler(this.handleResponseNotifyCustomerInformation.bind(this)),
      ],
      [
        OCPP20RequestCommand.NOTIFY_REPORT,
        this.toResponseHandler(this.handleResponseNotifyReport.bind(this)),
      ],
      [
        OCPP20RequestCommand.SECURITY_EVENT_NOTIFICATION,
        this.toResponseHandler(this.handleResponseSecurityEventNotification.bind(this)),
      ],
      [
        OCPP20RequestCommand.SIGN_CERTIFICATE,
        this.toResponseHandler(this.handleResponseSignCertificate.bind(this)),
      ],
      [
        OCPP20RequestCommand.STATUS_NOTIFICATION,
        this.toResponseHandler(this.handleResponseStatusNotification.bind(this)),
      ],
      [
        OCPP20RequestCommand.TRANSACTION_EVENT,
        this.toResponseHandler(this.handleResponseTransactionEvent.bind(this)),
      ],
    ])
    this.payloadValidatorFunctions = createPayloadValidatorMap(
      OCPP20ServiceUtils.createResponsePayloadConfigs(),
      OCPP20ServiceUtils.createPayloadOptions(moduleName, 'constructor'),
      this.ajv
    )
    this.incomingRequestResponsePayloadValidateFunctions = createPayloadValidatorMap(
      OCPP20ServiceUtils.createIncomingRequestResponsePayloadConfigs(),
      OCPP20ServiceUtils.createPayloadOptions(moduleName, 'constructor'),
      this.ajvIncomingRequest
    )
  }

  /**
   * Check whether a request command is supported by the charging station.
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

  private handleResponseAuthorize (
    chargingStation: ChargingStation,
    payload: OCPP20AuthorizeResponse,
    requestPayload: OCPP20AuthorizeRequest
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseAuthorize: Authorize response received, status: ${payload.idTokenInfo.status}`
    )
    // C10.FR.04: Update Authorization Cache entry upon receipt of AuthorizationResponse
    OCPP20ServiceUtils.updateAuthorizationCache(
      chargingStation,
      requestPayload.idToken,
      payload.idTokenInfo
    )
  }

  private handleResponseBootNotification (
    chargingStation: ChargingStation,
    payload: OCPP20BootNotificationResponse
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
          buildConfigKey(
            OCPP20ComponentName.OCPPCommCtrlr,
            OCPP20OptionalVariableName.HeartbeatInterval
          ),
          payload.interval.toString(),
          {},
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
      }' state on the CSMS`
      payload.status === RegistrationStatusEnumType.REJECTED
        ? logger.warn(logMsg)
        : logger.info(logMsg)
    } else {
      delete chargingStation.bootNotificationResponse
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseBootNotification: Charging station boot notification response received: %j with undefined registration status`,
        payload
      )
    }
  }

  private handleResponseDataTransfer (
    chargingStation: ChargingStation,
    payload: OCPP20DataTransferResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseDataTransfer: DataTransfer response received, status: ${payload.status}`
    )
  }

  private handleResponseFirmwareStatusNotification (
    chargingStation: ChargingStation,
    payload: OCPP20FirmwareStatusNotificationResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseFirmwareStatusNotification: FirmwareStatusNotification response received successfully`
    )
  }

  private handleResponseGet15118EVCertificate (
    chargingStation: ChargingStation,
    payload: OCPP20Get15118EVCertificateResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseGet15118EVCertificate: Get15118EVCertificate response received, status: ${payload.status}`
    )
  }

  private handleResponseGetCertificateStatus (
    chargingStation: ChargingStation,
    payload: OCPP20GetCertificateStatusResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseGetCertificateStatus: GetCertificateStatus response received, status: ${payload.status}`
    )
  }

  private handleResponseHeartbeat (
    chargingStation: ChargingStation,
    payload: OCPP20HeartbeatResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseHeartbeat: Heartbeat response received at ${convertToDate(payload.currentTime)?.toISOString() ?? 'unknown'}`
    )
  }

  private handleResponseLogStatusNotification (
    chargingStation: ChargingStation,
    payload: OCPP20LogStatusNotificationResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseLogStatusNotification: LogStatusNotification response received successfully`
    )
  }

  private handleResponseMeterValues (
    chargingStation: ChargingStation,
    payload: OCPP20MeterValuesResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseMeterValues: MeterValues response received successfully`
    )
  }

  private handleResponseNotifyCustomerInformation (
    chargingStation: ChargingStation,
    payload: OCPP20NotifyCustomerInformationResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseNotifyCustomerInformation: NotifyCustomerInformation response received successfully`
    )
  }

  private handleResponseNotifyReport (
    chargingStation: ChargingStation,
    payload: OCPP20NotifyReportResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseNotifyReport: NotifyReport response received successfully`
    )
  }

  private handleResponseSecurityEventNotification (
    chargingStation: ChargingStation,
    payload: OCPP20SecurityEventNotificationResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseSecurityEventNotification: SecurityEventNotification response received successfully`
    )
  }

  private handleResponseSignCertificate (
    chargingStation: ChargingStation,
    payload: OCPP20SignCertificateResponse,
    requestPayload: OCPP20SignCertificateRequest
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseSignCertificate: SignCertificate response received, status: ${payload.status}`
    )
    if (payload.status === GenericStatus.Accepted) {
      // Optional-chain: `getCertSigningRetryManager` returns undefined
      // when the station has been stopped.
      OCPP20IncomingRequestService.getInstance()
        .getCertSigningRetryManager(chargingStation)
        ?.startRetryTimer(requestPayload.certificateType)
    }
  }

  private handleResponseStatusNotification (
    chargingStation: ChargingStation,
    payload: OCPP20StatusNotificationResponse
  ): void {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseStatusNotification: StatusNotification response received successfully`
    )
  }

  /**
   * Handles TransactionEvent response from CSMS.
   *
   * Per OCPP 2.0.1 spec (D01, D05): If the Charging Station started a transaction based on
   * local authorization, but receives an Invalid, Blocked, Expired, or NoCredit status in the
   * TransactionEventResponse idTokenInfo, the Charging Station SHALL stop the transaction.
   * @param chargingStation - The charging station instance
   * @param payload - The TransactionEvent response payload from CSMS
   * @param requestPayload - The original TransactionEvent request payload
   */
  private async handleResponseTransactionEvent (
    chargingStation: ChargingStation,
    payload: OCPP20TransactionEventResponse,
    requestPayload: OCPP20TransactionEventRequest
  ): Promise<void> {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEvent: TransactionEvent(${requestPayload.eventType}) response received`
    )
    const replayOwner = OCPP20ServiceUtils.getReplayedTransactionEventOwner(requestPayload)
    const evseId =
      replayOwner?.evseId ??
      requestPayload.evse?.id ??
      chargingStation.getEvseIdByTransactionId(requestPayload.transactionInfo.transactionId)
    const connectorId =
      replayOwner?.connectorId ??
      requestPayload.evse?.connectorId ??
      chargingStation.getConnectorIdByTransactionId(requestPayload.transactionInfo.transactionId)
    const connectorStatus =
      connectorId != null ? chargingStation.getConnectorStatus(connectorId, evseId) : undefined
    const endedTransactionQueued =
      connectorStatus != null &&
      hasQueuedEndedTransactionEvent(connectorStatus, requestPayload.transactionInfo.transactionId)
    const transactionEnding =
      connectorStatus != null && (isTransactionEnding(connectorStatus) || endedTransactionQueued)
    const replayedTransactionEvent =
      OCPP20ServiceUtils.isReplayedTransactionEventRequest(requestPayload)
    const responseState: TransactionEventResponseState = {
      connectorId,
      connectorStatus,
      evseId,
      replayedTransactionEvent,
      transactionEnding,
    }
    switch (requestPayload.eventType) {
      case OCPP20TransactionEventEnumType.Ended:
        await this.handleResponseTransactionEventEnded(
          chargingStation,
          requestPayload,
          responseState
        )
        break
      case OCPP20TransactionEventEnumType.Started:
        this.handleResponseTransactionEventStarted(
          chargingStation,
          payload,
          requestPayload,
          responseState
        )
        break
    }
    if (payload.totalCost != null) {
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEvent: Total cost: ${payload.totalCost.toString()}`
      )
    }
    if (payload.chargingPriority != null) {
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEvent: Charging priority: ${payload.chargingPriority.toString()}`
      )
    }
    if (payload.idTokenInfo != null) {
      this.handleResponseTransactionEventIdTokenInfo(
        chargingStation,
        requestPayload,
        payload.idTokenInfo,
        transactionEnding
      )
    }
    if (payload.updatedPersonalMessage != null) {
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEvent: Updated personal message format: ${payload.updatedPersonalMessage.format}, content: ${payload.updatedPersonalMessage.content}`
      )
    }
  }

  /**
   * Handles the Ended branch of a TransactionEvent response: dequeues a
   * replayed head event, finalizes the transaction cleanup, or destroys a
   * lingering coherent session when the connector is unknown.
   * @param chargingStation - The charging station instance
   * @param requestPayload - The original TransactionEvent request payload
   * @param responseState - Connector and transaction state resolved from the response
   */
  private async handleResponseTransactionEventEnded (
    chargingStation: ChargingStation,
    requestPayload: OCPP20TransactionEventRequest,
    responseState: TransactionEventResponseState
  ): Promise<void> {
    const { connectorId, connectorStatus, evseId, replayedTransactionEvent } = responseState
    let replayedHeadDequeued = false
    if (replayedTransactionEvent) {
      if (connectorStatus?.transactionEventQueue?.[0]?.request !== requestPayload) return
      shiftBoundedTransactionEvent(connectorStatus)
      replayedHeadDequeued = true
    }
    if (connectorId != null && connectorStatus != null) {
      const transactionFinalized = await OCPP20ServiceUtils.cleanupEndedTransaction(
        chargingStation,
        connectorId,
        connectorStatus,
        evseId,
        requestPayload.transactionInfo.transactionId
      )
      if (replayedHeadDequeued && !transactionFinalized) {
        chargingStation.saveTransactionEventQueues()
      }
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventEnded: Transaction ${requestPayload.transactionInfo.transactionId} ENDED on connector ${connectorId.toString()}`
      )
    } else {
      // connectorId is unknown (e.g. connector state already reset before
      // the CSMS response arrived). Destroy any lingering coherent session
      // so the Map does not leak entries — symmetric with the OCPP 1.6
      // defensive destroy in handleResponseStopTransaction.
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventEnded: Ending transaction ${requestPayload.transactionInfo.transactionId} on unknown connector — connector state already reset`
      )
      chargingStation.destroyCoherentSession(requestPayload.transactionInfo.transactionId)
    }
  }

  /**
   * Handles the idTokenInfo section of a TransactionEvent response: logs the
   * authorization outcome, de-authorizes the transaction when the CSMS
   * rejected the idToken (E05.FR.09/FR.10, E06.FR.04), and updates the
   * authorization cache (C10.FR.01/04/05).
   * @param chargingStation - The charging station instance
   * @param requestPayload - The original TransactionEvent request payload
   * @param idTokenInfo - The idTokenInfo section of the response payload
   * @param transactionEnding - Whether the transaction is already ending
   */
  private handleResponseTransactionEventIdTokenInfo (
    chargingStation: ChargingStation,
    requestPayload: OCPP20TransactionEventRequest,
    idTokenInfo: OCPP20IdTokenInfoType,
    transactionEnding: boolean
  ): void {
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventIdTokenInfo: IdToken info status: ${idTokenInfo.status}`
    )
    // E05.FR.09/FR.10 + E06.FR.04: Deauthorize when idToken not Accepted by CSMS.
    // Override gate documented on `ChargingStationTemplate.forceTransactionOnInvalidIdToken`.
    const forceTransactionOnInvalidIdToken =
      chargingStation.stationInfo?.forceTransactionOnInvalidIdToken === true
    const overrideRejection =
      forceTransactionOnInvalidIdToken &&
      requestPayload.eventType === OCPP20TransactionEventEnumType.Started
    if (
      idTokenInfo.status !== OCPP20AuthorizationStatusEnumType.Accepted &&
      !overrideRejection &&
      !transactionEnding
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventIdTokenInfo: IdToken authorization rejected with status '${idTokenInfo.status}', de-authorizing transaction per E05.FR.09/E05.FR.10/E06.FR.04`
      )
      const txConnectorId = chargingStation.getConnectorIdByTransactionId(
        requestPayload.transactionInfo.transactionId
      )
      const txEvseId = chargingStation.getEvseIdByTransactionId(
        requestPayload.transactionInfo.transactionId
      )
      if (txConnectorId != null && txEvseId != null) {
        OCPP20ServiceUtils.requestDeauthorizeTransaction(
          chargingStation,
          txConnectorId,
          txEvseId
        ).catch((error: unknown) => {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventIdTokenInfo: Error de-authorizing transaction ${requestPayload.transactionInfo.transactionId} on connector ${txConnectorId.toString()}:`,
            error
          )
        })
      } else {
        logger.warn(
          `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventIdTokenInfo: Could not find connector for transaction ${requestPayload.transactionInfo.transactionId}, cannot de-authorize`
        )
      }
    } else if (
      idTokenInfo.status !== OCPP20AuthorizationStatusEnumType.Accepted &&
      transactionEnding
    ) {
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventIdTokenInfo: Transaction ${requestPayload.transactionInfo.transactionId} is already ending; skipping redundant de-authorization events`
      )
    } else if (overrideRejection) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventIdTokenInfo: Forcing transaction ${requestPayload.transactionInfo.transactionId} on eventType=Started despite idTokenInfo status '${idTokenInfo.status}' per forceTransactionOnInvalidIdToken=true`
      )
    }
    // C10.FR.01/04/05: Update auth cache with idTokenInfo from response
    if (requestPayload.idToken != null) {
      OCPP20ServiceUtils.updateAuthorizationCache(
        chargingStation,
        requestPayload.idToken,
        idTokenInfo
      )
    }
  }

  /**
   * Handles the Started branch of a TransactionEvent response: marks the
   * transaction started on the connector state when the response owns the
   * active start, then locks the connector, starts the meter values sessions,
   * and creates the coherent session.
   * @param chargingStation - The charging station instance
   * @param payload - The TransactionEvent response payload from CSMS
   * @param requestPayload - The original TransactionEvent request payload
   * @param responseState - Connector and transaction state resolved from the response
   */
  private handleResponseTransactionEventStarted (
    chargingStation: ChargingStation,
    payload: OCPP20TransactionEventResponse,
    requestPayload: OCPP20TransactionEventRequest,
    responseState: TransactionEventResponseState
  ): void {
    const { connectorId, connectorStatus, evseId, transactionEnding } = responseState
    const ownsRestoredQueuedStart =
      connectorStatus?.transactionRestored === true &&
      connectorStatus.transactionStarted !== true &&
      connectorStatus.transactionEventQueue?.[0]?.request === requestPayload
    const ownsActiveStart =
      connectorStatus?.transactionId?.toString() ===
        requestPayload.transactionInfo.transactionId &&
      (connectorStatus.transactionStarting === true ||
        connectorStatus.transactionPending === true ||
        ownsRestoredQueuedStart)
    if (ownsActiveStart && !transactionEnding) {
      connectorStatus.transactionStarted = true
      connectorStatus.transactionPending = false
      connectorStatus.transactionStarting = false
      connectorStatus.transactionIdTag ??= requestPayload.idToken?.idToken
      connectorStatus.transactionStart ??= new Date()
      connectorStatus.transactionEnergyActiveImportRegisterValue ??= 0
      const isIdTokenAccepted =
        payload.idTokenInfo == null ||
        payload.idTokenInfo.status === OCPP20AuthorizationStatusEnumType.Accepted ||
        chargingStation.stationInfo?.forceTransactionOnInvalidIdToken === true
      if (isIdTokenAccepted) {
        connectorStatus.locked = true
      }
      if (connectorId != null && isIdTokenAccepted) {
        sendAndSetConnectorStatus(
          chargingStation,
          {
            connectorId,
            connectorStatus: ConnectorStatusEnum.Occupied,
            ...(evseId != null && { evseId }),
          },
          {
            expectedTransactionId: requestPayload.transactionInfo.transactionId,
            send: true,
          }
        ).catch((error: unknown) => {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventStarted: Error sending StatusNotification(Occupied):`,
            error
          )
        })
        if (connectorStatus.transactionRestored !== true) {
          const txUpdatedInterval = OCPP20ServiceUtils.getTxUpdatedInterval(chargingStation)
          OCPP20ServiceUtils.startUpdatedMeterValues(
            chargingStation,
            connectorId,
            txUpdatedInterval,
            evseId
          )
          const txEndedInterval = OCPP20ServiceUtils.getTxEndedInterval(chargingStation)
          OCPP20ServiceUtils.startEndedMeterValues(
            chargingStation,
            connectorId,
            txEndedInterval,
            evseId
          )
          // Create coherent MeterValues session after transactionId is known.
          // Restored transactions are reconciled once after replay finishes.
          chargingStation.createCoherentSession(
            requestPayload.transactionInfo.transactionId,
            connectorId,
            evseId
          )
        }
      }
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleResponseTransactionEventStarted: Transaction ${requestPayload.transactionInfo.transactionId} STARTED on connector ${String(connectorId)}`
      )
    }
  }
}
