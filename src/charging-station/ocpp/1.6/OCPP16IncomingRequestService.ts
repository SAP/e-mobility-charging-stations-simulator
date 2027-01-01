import type { ValidateFunction } from 'ajv'

import { Client, type FTPResponse } from 'basic-ftp'
import {
  addSeconds,
  differenceInSeconds,
  type Interval,
  isDate,
  secondsToMilliseconds,
} from 'date-fns'
import { maxTime } from 'date-fns/constants'
import { randomInt } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'
import { create } from 'tar'

import {
  canProceedChargingProfile,
  type ChargingStation,
  checkChargingStationState,
  getConfigurationKey,
  getConnectorChargingProfiles,
  getIdTagsFile,
  isSupervisionOcppKeyActive,
  isSupportedSupervisionUrl,
  prepareChargingProfileKind,
  removeExpiredReservations,
  resetAuthorizeConnectorStatus,
  setConfigurationKeyValue,
} from '../../../charging-station/index.js'
import {
  captureTransactionIntervalState,
  completeTransactionIntervalState,
  recordFrozenTransactionIntervalEmission,
  resolveInletToOutputEfficiency,
  restoreTransactionIntervalState,
  type TransactionMeterValueDelivery,
  TransactionMeterValueDeliveryBarrier,
} from '../../../charging-station/meter-values/index.js'
import { BaseError, OCPPError } from '../../../exception/index.js'
import {
  type ChangeConfigurationRequest,
  type ChangeConfigurationResponse,
  type ClearCacheResponse,
  type ConfigurationKey,
  ConfigurationSection,
  type ConfigurationStatus,
  type ConnectorStatus,
  ErrorType,
  type GenericResponse,
  GenericStatus,
  type GetConfigurationRequest,
  type GetConfigurationResponse,
  type GetDiagnosticsRequest,
  type GetDiagnosticsResponse,
  type IncomingRequestCommand,
  type IncomingRequestHandler,
  isOCPP16ChargingProfile,
  type JsonType,
  type LogConfiguration,
  OCPP16AuthorizationStatus,
  OCPP16AvailabilityType,
  type OCPP16BootNotificationRequest,
  type OCPP16BootNotificationResponse,
  type OCPP16CancelReservationRequest,
  type OCPP16ChangeAvailabilityRequest,
  type OCPP16ChangeAvailabilityResponse,
  OCPP16ChargePointStatus,
  type OCPP16ChargingProfile,
  OCPP16ChargingProfilePurposeType,
  type OCPP16ChargingSchedule,
  type OCPP16ClearChargingProfileRequest,
  type OCPP16ClearChargingProfileResponse,
  type OCPP16DataTransferRequest,
  type OCPP16DataTransferResponse,
  OCPP16DiagnosticsStatus,
  type OCPP16DiagnosticsStatusNotificationRequest,
  type OCPP16DiagnosticsStatusNotificationResponse,
  OCPP16FirmwareStatus,
  type OCPP16FirmwareStatusNotificationRequest,
  type OCPP16FirmwareStatusNotificationResponse,
  type OCPP16GetCompositeScheduleRequest,
  type OCPP16GetCompositeScheduleResponse,
  type OCPP16GetLocalListVersionResponse,
  type OCPP16HeartbeatRequest,
  type OCPP16HeartbeatResponse,
  OCPP16IncomingRequestCommand,
  OCPP16MessageTrigger,
  OCPP16MeterValueContext,
  type OCPP16MeterValuesRequest,
  type OCPP16MeterValuesResponse,
  OCPP16RequestCommand,
  type OCPP16ReserveNowRequest,
  type OCPP16ReserveNowResponse,
  type OCPP16SendLocalListRequest,
  type OCPP16SendLocalListResponse,
  OCPP16StandardParametersKey,
  type OCPP16StatusNotificationResponse,
  OCPP16StopTransactionReason,
  OCPP16SupportedFeatureProfiles,
  type OCPP16TriggerMessageRequest,
  type OCPP16TriggerMessageResponse,
  OCPP16TriggerMessageStatus,
  type OCPP16UpdateFirmwareRequest,
  type OCPP16UpdateFirmwareResponse,
  OCPP16UpdateType,
  type OCPPConfigurationKey,
  OCPPVersion,
  type RemoteStartTransactionRequest,
  type RemoteStopTransactionRequest,
  ReservationTerminationReason,
  type ResetRequest,
  ResetType,
  type SetChargingProfileRequest,
  type SetChargingProfileResponse,
  type StatusNotificationOptions,
  type UnlockConnectorRequest,
  type UnlockConnectorResponse,
} from '../../../types/index.js'
import {
  clampToSafeTimerValue,
  Configuration,
  Constants,
  convertToDate,
  convertToInt,
  convertToIntOrNaN,
  ensureError,
  formatDurationMilliSeconds,
  getEnumStringValue,
  handleIncomingRequestError,
  isEmpty,
  isNotEmptyArray,
  isNotEmptyString,
  isValidRandomIntBounds,
  logger,
  sleep,
  truncateId,
} from '../../../utils/index.js'
import { AuthContext, type DifferentialAuthEntry, OCPPAuthServiceFactory } from '../auth/index.js'
import { sendAndSetConnectorStatus } from '../OCPPConnectorStatusOperations.js'
import { OCPPConstants } from '../OCPPConstants.js'
import { OCPPIncomingRequestService } from '../OCPPIncomingRequestService.js'
import { isIdTagAuthorized } from '../OCPPServiceOperations.js'
import {
  assertMeterValueBuilderResult,
  buildMeterValue,
  createPayloadValidatorMap,
  isConnectorIdValid,
  isIncomingRequestCommandSupported,
  isMessageTriggerSupported,
} from '../OCPPServiceUtils.js'
import {
  claimPublicKeyDelivery,
  releasePublicKeyDelivery,
  retainPublicKeyDelivery,
} from '../OCPPSignedMeterValueUtils.js'
import { OCPP16Constants } from './OCPP16Constants.js'
import { OCPP16ServiceUtils } from './OCPP16ServiceUtils.js'

const moduleName = 'OCPP16IncomingRequestService'

const integerConfigurationKeys = new Set([
  OCPP16StandardParametersKey.ConnectionTimeOut,
  OCPP16StandardParametersKey.HeartBeatInterval,
  OCPP16StandardParametersKey.HeartbeatInterval,
  OCPP16StandardParametersKey.MeterValueSampleInterval,
  OCPP16StandardParametersKey.TransactionMessageAttempts,
  OCPP16StandardParametersKey.TransactionMessageRetryInterval,
  OCPP16StandardParametersKey.WebSocketPingInterval,
])

const requireOCPP16ChargePointStatus = (status: string | undefined): OCPP16ChargePointStatus => {
  const ocpp16Status = getEnumStringValue(OCPP16ChargePointStatus, status)
  if (ocpp16Status == null) {
    throw new BaseError(`Invalid OCPP 1.6 charge point status '${String(status)}'`)
  }
  return ocpp16Status
}

const resolveTriggeredStatusNotificationStatus = (
  chargingStation: ChargingStation,
  connectorId: number,
  status: string | undefined
): OCPP16ChargePointStatus => {
  let resolved = status
  if (resolved == null && connectorId === 0) {
    resolved =
      chargingStation.getConnectorStatus(0)?.availability === OCPP16AvailabilityType.Operative
        ? OCPP16ChargePointStatus.Available
        : OCPP16ChargePointStatus.Unavailable
  }
  return requireOCPP16ChargePointStatus(resolved)
}

const resolveDiagnosticsTriggerStatus = (
  chargingStation: ChargingStation,
  stationState: OCPP16StationState | undefined
): OCPP16DiagnosticsStatus => {
  // §4.4 + §7.24: Idle when not busy uploading diagnostics.
  // Cross-check the per-station lifecycle flag so a stale
  // stationInfo.diagnosticsStatus (e.g. left at 'Uploading'
  // after an exception unwind of the FTP path) does not
  // leak to the CSMS.
  const diagnosticsInProgress = stationState?.diagnosticsUploadInProgress === true
  const diagnosticsStatus = chargingStation.stationInfo?.diagnosticsStatus
  return diagnosticsInProgress && diagnosticsStatus === OCPP16DiagnosticsStatus.Uploading
    ? OCPP16DiagnosticsStatus.Uploading
    : OCPP16DiagnosticsStatus.Idle
}

const resolveFirmwareTriggerStatus = (
  chargingStation: ChargingStation,
  stationState: OCPP16StationState | undefined
): OCPP16FirmwareStatus => {
  // §4.5 + §7.25: Idle when not busy downloading/installing
  // firmware. Cross-check the per-station lifecycle flag so
  // a stale stationInfo.firmwareStatus (e.g. left at
  // 'Downloading' after an exception unwind of
  // updateFirmwareSimulation) does not leak to the CSMS.
  const firmwareInProgress = stationState?.firmwareUpdateInProgress === true
  const firmwareStatus = chargingStation.stationInfo?.firmwareStatus
  return firmwareInProgress &&
    (firmwareStatus === OCPP16FirmwareStatus.Downloading ||
      firmwareStatus === OCPP16FirmwareStatus.Downloaded ||
      firmwareStatus === OCPP16FirmwareStatus.Installing)
    ? firmwareStatus
    : OCPP16FirmwareStatus.Idle
}

const requireOCPP16ChargingProfiles = (
  chargingProfiles: ConnectorStatus['chargingProfiles']
): OCPP16ChargingProfile[] => {
  const profiles = chargingProfiles ?? []
  if (!profiles.every(isOCPP16ChargingProfile)) {
    throw new BaseError('Charging profiles do not match OCPP 1.6')
  }
  return profiles
}

/**
 * Per-station lifecycle state carried on {@link OCPP16IncomingRequestService}.
 *
 * OCPP 1.6 core-profile `GetDiagnostics.req` and `UpdateFirmware.req`
 * payloads do not carry a `requestId` (unlike OCPP 2.0.1 `GetLog` /
 * `UpdateFirmware`, and unlike the OCPP 1.6 Security-Extension
 * `SignedUpdateFirmware` variant which the simulator does not
 * implement), so lifecycle progress is tracked with boolean flags
 * rather than requestId-presence sentinels.
 */
interface OCPP16StationState {
  /**
   * `AbortController` scoped to the in-flight diagnostics FTP upload
   * spawned by the FTP branch of `handleRequestGetDiagnostics`. Set
   * synchronously with `diagnosticsUploadInProgress = true` at entry;
   * released by the handler's `finally` clause via identity guard
   * (comparison against the local variable) so a superseding
   * request that has already overwritten the state reference is not
   * clobbered by the superseded handler's late cleanup. Aborted from
   * two sites:
   * 1. `handleRequestGetDiagnostics`'s FTP-branch entry guard when a
   *    superseding request arrives while a prior lifecycle is still
   *    in flight. The `abort` listener closes the `basic-ftp` client,
   *    which rejects the pending `uploadFrom` promise with
   *    `User closed client during task`; the outer catch then emits
   *    the terminal `DiagnosticsStatusNotification(UploadFailed)` per
   *    OCPP 1.6 §4.4 / §7.24 (uncorrelated terminal — §6.17 does not
   *    carry a `requestId`, so the temporal position tells the CSMS
   *    which upload it belonged to).
   * 2. {@link OCPP16IncomingRequestService.resetStationState} on
   *    `stop()`, following the cancel-before-mark ordering documented
   *    on {@link OCPP20IncomingRequestService.resetStationState}.
   */
  activeDiagnosticsAbortController?: AbortController
  /**
   * `setTimeout` handle for a deferred `updateFirmwareSimulation`
   * scheduled by the `UPDATE_FIRMWARE` event listener when the incoming
   * request carries a future `retrieveDate`. Released by
   * {@link OCPP16IncomingRequestService.cancelDeferredFirmwareUpdate}
   * on stop, supersession, or normal fire.
   */
  deferredFirmwareUpdateTimer?: NodeJS.Timeout
  /**
   * `true` while a diagnostics upload lifecycle is active (from the
   * FTP upload branch of `handleRequestGetDiagnostics` entry to its
   * terminal status emission or exception unwind). Read at two sites:
   * 1. The `TriggerMessage(DiagnosticsStatusNotification)` case: emits
   *    `Idle` unless the flag is set, so a stale
   *    `stationInfo.diagnosticsStatus` left at `Uploading` after an
   *    exception unwind does not leak to the CSMS, per OCPP 1.6 §4.4 /
   *    §7.24 (Idle when not busy uploading diagnostics).
   * 2. `handleRequestGetDiagnostics`'s FTP-branch entry guard: indicates
   *    that a prior lifecycle is still in flight and therefore must be
   *    aborted before the new one claims the state. The abort path
   *    piggybacks on `activeDiagnosticsAbortController`; the flag stays
   *    `true` synchronously across the abort-then-install handoff so
   *    the trigger cross-check above cannot observe a false idle window
   *    during supersession. Once the superseding handler resolves
   *    (normally, via early return, or via exception) its
   *    identity-guarded `finally` clears the flag — the superseded
   *    handler's terminal `UploadFailed` emission may still be in
   *    flight after that point, and a trigger arriving during that
   *    narrow window will observe `Idle` (transport already closed by
   *    `ftpClient?.close()`, per §4.4 "not busy uploading").
   */
  diagnosticsUploadInProgress?: boolean
  /**
   * `true` while a firmware update lifecycle is active (from
   * `updateFirmwareSimulation` entry to its terminal status emission
   * or exception unwind). Read at three sites:
   * 1. The `TriggerMessage(FirmwareStatusNotification)` case: emits
   *    `Idle` unless the flag is set and `stationInfo.firmwareStatus`
   *    is in the §4.5 / §7.25 pass-through set, so a stale non-terminal
   *    status left by an exception unwind does not leak to the CSMS.
   * 2. `handleRequestUpdateFirmware`'s re-entry guard: warn-logs and
   *    returns the empty `UpdateFirmware.conf` payload when a
   *    concurrent request arrives (OCPP 1.6 `UpdateFirmware.conf` has
   *    no fields to signal rejection to the CSMS).
   * 3. `updateFirmwareSimulation`'s entry guard: early-returns before
   *    the try/finally when a prior lifecycle is still in flight,
   *    preventing duplicate `FirmwareStatusNotification` progress
   *    messages if the base-class event dispatcher fans out a second
   *    invocation before the first completes.
   */
  firmwareUpdateInProgress?: boolean
  /**
   * `true` after {@link OCPPIncomingRequestService.stop} has released
   * per-station resources via {@link resetStationState}. Never
   * set from OCPP 1.6 code directly.
   */
  stopped?: boolean
  triggeredMeterValueTargets?: Set<TriggeredMeterValueTarget>
}

interface ResolvedTriggerMeterValueCandidate {
  readonly connectorId: number
  readonly connectorStatus: ConnectorStatus
  readonly transactionId?: number
}

interface TriggeredMeterValueTarget {
  cancelled?: boolean
  readonly connectorStatus: ConnectorStatus
  readonly delivery?: TransactionMeterValueDelivery
  readonly intervalState?: ReturnType<typeof captureTransactionIntervalState>
  readonly publicKeyIncluded: boolean
  readonly request: OCPP16MeterValuesRequest
  reservationReleased?: boolean
  readonly transactionId?: number
  readonly triggerRequest: OCPP16TriggerMessageRequest
}

/**
 * OCPP 1.6 Incoming Request Service - handles and processes all incoming requests
 * from the Central System (CS) to the Charging Station (CP) using OCPP 1.6 protocol.
 *
 * This service class is responsible for:
 * - **Request Reception**: Receiving and routing OCPP 1.6 incoming requests from Central System
 * - **Payload Validation**: Validating incoming request payloads against OCPP 1.6 JSON schemas
 * - **Request Processing**: Executing business logic for each OCPP 1.6 request type
 * - **Response Generation**: Creating and sending appropriate responses back to Central System
 * - **Error Handling**: Managing protocol-level and application-level errors
 *
 * Supported OCPP 1.6 Incoming Request Types:
 * - **Configuration Management**: ChangeConfiguration, GetConfiguration, GetLocalListVersion
 * - **Remote Operations**: RemoteStartTransaction, RemoteStopTransaction, UnlockConnector
 * - **Firmware Management**: GetDiagnostics, UpdateFirmware, Reset
 * - **Reservation Management**: ReserveNow, CancelReservation
 * - **Charging Profiles**: SetChargingProfile, ClearChargingProfile, GetCompositeSchedule
 * - **Monitoring**: GetLocalListVersion, TriggerMessage
 *
 * Architecture Pattern:
 * This class extends OCPPIncomingRequestService and implements OCPP 1.6-specific
 * request handling logic. It uses a handler mapping pattern where each request type
 * is mapped to a specific handler method, providing clean separation of concerns.
 *
 * Validation Workflow:
 * 1. Incoming request received and parsed
 * 2. Payload validated against OCPP 1.6 JSON schema
 * 3. Request routed to appropriate handler method
 * 4. Business logic executed with charging station state management
 * 5. Response payload validated and sent back to Central System
 * @see {@link validateIncomingRequestPayload} Request payload validation method
 * @see {@link handleRequestRemoteStartTransaction} Example request handler
 */

export class OCPP16IncomingRequestService extends OCPPIncomingRequestService<OCPP16StationState> {
  protected readonly csmsName = 'Central System'
  protected readonly incomingRequestHandlers: Map<IncomingRequestCommand, IncomingRequestHandler>

  protected readonly moduleName = moduleName

  protected payloadValidatorFunctions: Map<OCPP16IncomingRequestCommand, ValidateFunction<JsonType>>

  protected readonly pendingStateBlockedCommands: IncomingRequestCommand[] = [
    OCPP16IncomingRequestCommand.REMOTE_START_TRANSACTION,
    OCPP16IncomingRequestCommand.REMOTE_STOP_TRANSACTION,
  ]

  private readonly pendingResetActions = new WeakMap<
    ResetRequest,
    (lifecycleSignal: AbortSignal) => Promise<void>
  >()

  private readonly pendingTriggeredMeterValues = new WeakMap<
    ConnectorStatus,
    Set<number | undefined>
  >()

  private readonly triggerMeterValuesReservations = new WeakMap<
    OCPP16TriggerMessageRequest,
    readonly TriggeredMeterValueTarget[]
  >()

  /**
   * Constructs an OCPP 1.6 Incoming Request Service with request handlers, validators, and event listeners.
   */
  public constructor () {
    super(OCPPVersion.VERSION_16)
    this.incomingRequestHandlers = new Map<IncomingRequestCommand, IncomingRequestHandler>([
      [
        OCPP16IncomingRequestCommand.CANCEL_RESERVATION,
        this.toRequestHandler(this.handleRequestCancelReservation.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.CHANGE_AVAILABILITY,
        this.toRequestHandler(this.handleRequestChangeAvailability.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.CHANGE_CONFIGURATION,
        this.toRequestHandler(this.handleRequestChangeConfiguration.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.CLEAR_CACHE,
        this.toRequestHandler(this.handleRequestClearCache.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.CLEAR_CHARGING_PROFILE,
        this.toRequestHandler(this.handleRequestClearChargingProfile.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.DATA_TRANSFER,
        this.toRequestHandler(this.handleRequestDataTransfer.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.GET_COMPOSITE_SCHEDULE,
        this.toRequestHandler(this.handleRequestGetCompositeSchedule.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.GET_CONFIGURATION,
        this.toRequestHandler(this.handleRequestGetConfiguration.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.GET_DIAGNOSTICS,
        this.toRequestHandler(this.handleRequestGetDiagnostics.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.GET_LOCAL_LIST_VERSION,
        this.toRequestHandler(this.handleRequestGetLocalListVersion.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.REMOTE_START_TRANSACTION,
        this.toRequestHandler(this.handleRequestRemoteStartTransaction.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.REMOTE_STOP_TRANSACTION,
        this.toRequestHandler(this.handleRequestRemoteStopTransaction.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.RESERVE_NOW,
        this.toRequestHandler(this.handleRequestReserveNow.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.RESET,
        this.toRequestHandler(this.handleRequestReset.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.SEND_LOCAL_LIST,
        this.toRequestHandler(this.handleRequestSendLocalList.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.SET_CHARGING_PROFILE,
        this.toRequestHandler(this.handleRequestSetChargingProfile.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.TRIGGER_MESSAGE,
        this.toRequestHandler(this.handleRequestTriggerMessage.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.UNLOCK_CONNECTOR,
        this.toRequestHandler(this.handleRequestUnlockConnector.bind(this)),
      ],
      [
        OCPP16IncomingRequestCommand.UPDATE_FIRMWARE,
        this.toRequestHandler(this.handleRequestUpdateFirmware.bind(this)),
      ],
    ])
    this.payloadValidatorFunctions = createPayloadValidatorMap(
      OCPP16ServiceUtils.createIncomingRequestPayloadConfigs(),
      OCPP16ServiceUtils.createPayloadOptions(moduleName, 'constructor'),
      this.ajv
    )
    // Handle incoming request events
    this.on(
      OCPP16IncomingRequestCommand.RESET,
      (chargingStation: ChargingStation, request: ResetRequest, response: GenericResponse) => {
        const action = this.pendingResetActions.get(request)
        this.pendingResetActions.delete(request)
        if (response.status !== GenericStatus.Accepted || action == null) return
        this.runOutsideIncomingRequestContext(() => {
          const lifecycleSignal = chargingStation.lifecycleAbortSignal
          action(lifecycleSignal).catch((error: unknown) => {
            logger.error(
              `${chargingStation.logPrefix()} ${moduleName}.constructor: Reset error:`,
              error
            )
          })
        })
      }
    )
    this.on(
      OCPP16IncomingRequestCommand.REMOTE_START_TRANSACTION,
      (
        chargingStation: ChargingStation,
        request: RemoteStartTransactionRequest,
        response: GenericResponse
      ) => {
        if (response.status === GenericStatus.Accepted) {
          const { chargingProfile, connectorId, idTag } = request
          if (connectorId == null) return
          const connectorStatus = chargingStation.getConnectorStatus(connectorId)
          if (connectorStatus != null) {
            connectorStatus.transactionRemoteStarted = true
          }
          if (chargingProfile != null) {
            OCPP16ServiceUtils.setChargingProfile(chargingStation, connectorId, chargingProfile)
            logger.debug(
              `${chargingStation.logPrefix()} ${moduleName}.constructor: Charging profile(s) set at delivered remote start transaction on ${
                // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                chargingStation.stationInfo?.chargingStationId
              }#${connectorId.toString()}`,
              chargingProfile
            )
          }
          OCPP16ServiceUtils.startTransactionOnConnector(chargingStation, connectorId, idTag)
            .then(response => {
              if (response.idTagInfo.status === OCPP16AuthorizationStatus.ACCEPTED) {
                logger.debug(
                  `${chargingStation.logPrefix()} ${moduleName}.constructor: Remote start transaction ACCEPTED on ${
                    // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                    chargingStation.stationInfo?.chargingStationId
                  }#${connectorId.toString()} for idTag '${truncateId(idTag)}'`
                )
              } else {
                logger.debug(
                  `${chargingStation.logPrefix()} ${moduleName}.constructor: Remote start transaction REJECTED on ${
                    // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                    chargingStation.stationInfo?.chargingStationId
                  }#${connectorId.toString()} for idTag '${truncateId(idTag)}'`
                )
              }
              return undefined
            })
            .catch((error: unknown) => {
              logger.error(
                `${chargingStation.logPrefix()} ${moduleName}.constructor: Remote start transaction error:`,
                error
              )
            })
        }
      }
    )
    this.on(
      OCPP16IncomingRequestCommand.REMOTE_STOP_TRANSACTION,
      (
        chargingStation: ChargingStation,
        request: RemoteStopTransactionRequest,
        response: GenericResponse
      ) => {
        if (response.status === GenericStatus.Accepted) {
          const { transactionId } = request
          const connectorId = chargingStation.getConnectorIdByTransactionId(transactionId)
          if (connectorId == null) {
            return
          }
          OCPP16ServiceUtils.remoteStopTransaction(chargingStation, connectorId)
            .then(response => {
              if (response.status === GenericStatus.Accepted) {
                logger.debug(
                  `${chargingStation.logPrefix()} ${moduleName}.constructor: Remote stop transaction ACCEPTED on ${
                    // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                    chargingStation.stationInfo?.chargingStationId
                  }#${connectorId.toString()} for transaction '${transactionId.toString()}'`
                )
              } else {
                logger.debug(
                  `${chargingStation.logPrefix()} ${moduleName}.constructor: Remote stop transaction REJECTED on ${
                    // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
                    chargingStation.stationInfo?.chargingStationId
                  }#${connectorId.toString()} for transaction '${transactionId.toString()}'`
                )
              }
              return undefined
            })
            .catch((error: unknown) => {
              logger.error(
                `${chargingStation.logPrefix()} ${moduleName}.constructor: Remote stop transaction error:`,
                error
              )
            })
        }
      }
    )
    this.on(
      OCPP16IncomingRequestCommand.TRIGGER_MESSAGE,
      (
        chargingStation: ChargingStation,
        request: OCPP16TriggerMessageRequest,
        response: OCPP16TriggerMessageResponse
      ) => {
        if (response.status !== OCPP16TriggerMessageStatus.ACCEPTED) {
          return
        }
        const { connectorId, requestedMessage } = request
        const errorHandler = (error: unknown): void => {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.constructor: Trigger ${requestedMessage} error:`,
            error
          )
        }
        switch (requestedMessage) {
          case OCPP16MessageTrigger.BootNotification:
            chargingStation.ocppRequestService
              .requestHandler<OCPP16BootNotificationRequest, OCPP16BootNotificationResponse>(
                chargingStation,
                OCPP16RequestCommand.BOOT_NOTIFICATION,
                chargingStation.bootNotificationRequest as OCPP16BootNotificationRequest,
                { skipBufferingOnError: true, triggerMessage: true }
              )
              .catch(errorHandler)
            break
          case OCPP16MessageTrigger.DiagnosticsStatusNotification: {
            chargingStation.ocppRequestService
              .requestHandler<
                OCPP16DiagnosticsStatusNotificationRequest,
                OCPP16DiagnosticsStatusNotificationResponse
              >(
                chargingStation,
                OCPP16RequestCommand.DIAGNOSTICS_STATUS_NOTIFICATION,
                {
                  status: resolveDiagnosticsTriggerStatus(
                    chargingStation,
                    this.getStationState(chargingStation)
                  ),
                },
                { triggerMessage: true }
              )
              .catch(errorHandler)
            break
          }
          case OCPP16MessageTrigger.FirmwareStatusNotification: {
            chargingStation.ocppRequestService
              .requestHandler<
                OCPP16FirmwareStatusNotificationRequest,
                OCPP16FirmwareStatusNotificationResponse
              >(
                chargingStation,
                OCPP16RequestCommand.FIRMWARE_STATUS_NOTIFICATION,
                {
                  status: resolveFirmwareTriggerStatus(
                    chargingStation,
                    this.getStationState(chargingStation)
                  ),
                },
                { triggerMessage: true }
              )
              .catch(errorHandler)
            break
          }
          case OCPP16MessageTrigger.Heartbeat:
            chargingStation.ocppRequestService
              .requestHandler<OCPP16HeartbeatRequest, OCPP16HeartbeatResponse>(
                chargingStation,
                OCPP16RequestCommand.HEARTBEAT,
                undefined,
                {
                  triggerMessage: true,
                }
              )
              .catch(errorHandler)
            break
          case OCPP16MessageTrigger.MeterValues: {
            const targets = this.triggerMeterValuesReservations.get(request)
            this.triggerMeterValuesReservations.delete(request)
            for (const target of targets ?? []) {
              const { connectorStatus, delivery, intervalState, publicKeyIncluded } = target
              const { transactionId } = target.request
              ;(async () => {
                const deliveryTurn = delivery?.waitForTurn()
                if (deliveryTurn != null) await deliveryTurn
                if (target.cancelled === true) return
                if (
                  intervalState != null &&
                  connectorStatus.transactionId?.toString() === intervalState.transactionId
                ) {
                  recordFrozenTransactionIntervalEmission(
                    connectorStatus,
                    target.request.meterValue[0],
                    'default',
                    chargingStation.getNumberOfPhases(),
                    resolveInletToOutputEfficiency(
                      chargingStation.stationInfo?.currentOutType,
                      chargingStation.stationInfo?.conversionEfficiency
                    )
                  )
                  completeTransactionIntervalState(
                    intervalState,
                    'default',
                    target.request.meterValue
                  )
                }
                const publicKeyDeliveryToken =
                  transactionId != null
                    ? claimPublicKeyDelivery(
                      connectorStatus,
                      transactionId,
                      target.request,
                      publicKeyIncluded
                    )
                    : undefined
                const deliveryState = {
                  buffered: false,
                  callError: false,
                  responseReceived: false,
                  sent: false,
                  transportErrorAmbiguous: false,
                }
                let deliverySettled = false
                const markDeliverySettled = (definitivelyRejected = false): void => {
                  if (deliverySettled) return
                  deliverySettled = true
                  this.releaseTriggeredMeterValueTarget(
                    chargingStation,
                    target,
                    definitivelyRejected
                  )
                }
                let restored = false
                const restoreRejectedDelivery = (): void => {
                  if (restored) return
                  restored = true
                  if (intervalState != null) {
                    restoreTransactionIntervalState(intervalState, connectorStatus, 'default')
                  }
                  releasePublicKeyDelivery(publicKeyDeliveryToken)
                }
                chargingStation.ocppRequestService
                  .requestHandler<OCPP16MeterValuesRequest, OCPP16MeterValuesResponse>(
                    chargingStation,
                    OCPP16RequestCommand.METER_VALUES,
                    target.request,
                    {
                      onError: (_error, isCallError) => {
                        deliveryState.callError ||= isCallError
                        if (isCallError) {
                          if (!deliveryState.transportErrorAmbiguous) restoreRejectedDelivery()
                          markDeliverySettled(!deliveryState.transportErrorAmbiguous)
                        }
                      },
                      onMessageSent: () => {
                        deliveryState.sent = true
                      },
                      onRequestBuffered: () => {
                        deliveryState.buffered = true
                        delivery?.markBuffered()
                      },
                      onResponseReceived: () => {
                        deliveryState.responseReceived = true
                        retainPublicKeyDelivery(publicKeyDeliveryToken)
                        markDeliverySettled()
                      },
                      onTransportError: (_error, deliveryAmbiguous) => {
                        deliveryState.transportErrorAmbiguous ||= deliveryAmbiguous
                        if (deliveryAmbiguous) retainPublicKeyDelivery(publicKeyDeliveryToken)
                      },
                      triggerMessage: true,
                    }
                  )
                  .then(() => {
                    retainPublicKeyDelivery(publicKeyDeliveryToken)
                    markDeliverySettled()
                    return undefined
                  })
                  .catch((error: unknown) => {
                    if (
                      !deliveryState.buffered &&
                      !deliveryState.callError &&
                      !deliveryState.responseReceived &&
                      !deliveryState.sent &&
                      !deliveryState.transportErrorAmbiguous
                    ) {
                      restoreRejectedDelivery()
                    } else if (
                      deliveryState.sent ||
                      deliveryState.responseReceived ||
                      deliveryState.transportErrorAmbiguous
                    ) {
                      retainPublicKeyDelivery(publicKeyDeliveryToken)
                    }
                    if (!deliveryState.buffered) markDeliverySettled()
                    errorHandler(error)
                  })
              })().catch((error: unknown) => {
                this.releaseTriggeredMeterValueTarget(chargingStation, target, true)
                errorHandler(error)
              })
            }
            break
          }
          case OCPP16MessageTrigger.StatusNotification:
            if (connectorId != null) {
              chargingStation.ocppRequestService
                .requestHandler<StatusNotificationOptions, OCPP16StatusNotificationResponse>(
                  chargingStation,
                  OCPP16RequestCommand.STATUS_NOTIFICATION,
                  {
                    connectorId,
                    status: resolveTriggeredStatusNotificationStatus(
                      chargingStation,
                      connectorId,
                      chargingStation.getConnectorStatus(connectorId)?.status
                    ),
                  },
                  {
                    triggerMessage: true,
                  }
                )
                .catch(errorHandler)
            } else {
              for (const { connectorId, connectorStatus } of chargingStation.iterateConnectors()) {
                chargingStation.ocppRequestService
                  .requestHandler<StatusNotificationOptions, OCPP16StatusNotificationResponse>(
                    chargingStation,
                    OCPP16RequestCommand.STATUS_NOTIFICATION,
                    {
                      connectorId,
                      status: resolveTriggeredStatusNotificationStatus(
                        chargingStation,
                        connectorId,
                        connectorStatus.status
                      ),
                    },
                    {
                      triggerMessage: true,
                    }
                  )
                  .catch(errorHandler)
              }
            }
            break
        }
      }
    )
    this.on(
      OCPP16IncomingRequestCommand.UPDATE_FIRMWARE,
      (
        chargingStation: ChargingStation,
        request: OCPP16UpdateFirmwareRequest,
        _response: OCPP16UpdateFirmwareResponse
      ) => {
        const retrieveDate = convertToDate(request.retrieveDate)
        if (retrieveDate == null) return
        const now = Date.now()
        if (retrieveDate.getTime() <= now) {
          this.updateFirmwareSimulation(chargingStation).catch((error: unknown) => {
            logger.error(
              `${chargingStation.logPrefix()} ${moduleName}.constructor: UpdateFirmware simulation error:`,
              error
            )
          })
        } else {
          // Fire-and-forget deferred update: setTimeout(...).unref() keeps
          // the pending timer from blocking node.js exit. The handle is
          // stored on OCPP16StationState so stop() cancels it via
          // resetStationState; the schedule site supersedes any prior
          // pending timer via the same helper, and the callback clears
          // the handle before the awaited simulation so resetStationState
          // never targets a fired timer.
          const stationState = this.getOrCreateStationState(chargingStation)
          // Silent-drop late `.on(UPDATE_FIRMWARE, ...)` dispatch after
          // `stop()`: the sealed state must not acquire a new
          // `deferredFirmwareUpdateTimer` write.
          if (stationState.stopped === true) {
            return
          }
          this.cancelDeferredFirmwareUpdate(stationState)
          // Clamp via canonical helper: a retrieveDate beyond
          // Constants.MAX_SETINTERVAL_DELAY_MS would otherwise be silently
          // reduced to 1 ms by Node and fire immediately.
          const delayMs = retrieveDate.getTime() - now
          const scheduleDelayMs = clampToSafeTimerValue(delayMs)
          if (scheduleDelayMs !== delayMs) {
            logger.warn(
              `${chargingStation.logPrefix()} ${moduleName}.constructor: UpdateFirmware retrieveDate delay ${delayMs.toString()} ms exceeds ${Constants.MAX_SETINTERVAL_DELAY_MS.toString()} ms, clamping to ${scheduleDelayMs.toString()} ms`
            )
          }
          stationState.deferredFirmwareUpdateTimer = setTimeout(() => {
            stationState.deferredFirmwareUpdateTimer = undefined
            this.updateFirmwareSimulation(chargingStation).catch((error: unknown) => {
              logger.error(
                `${chargingStation.logPrefix()} ${moduleName}.constructor: UpdateFirmware simulation error:`,
                error
              )
            })
          }, scheduleDelayMs).unref()
        }
      }
    )
  }

  public changeConfiguration (
    chargingStation: ChargingStation,
    key: string,
    value: string
  ): ConfigurationStatus {
    return this.handleRequestChangeConfiguration(chargingStation, { key, value }).status
  }

  /**
   * @returns Fresh state with all optional {@link OCPP16StationState}
   *   fields unset. Fields are lazily assigned by the request handlers
   *   that own them (see {@link OCPP16StationState}).
   */
  protected override createStationState (): OCPP16StationState {
    return {}
  }

  /**
   * Measures exact MeterValues snapshots retained by TriggerMessage delivery callbacks.
   * @param commandName - Incoming command associated with the response.
   * @param commandPayload - Exact incoming request payload owning the reservation.
   * @returns Serialized bytes retained by the reservation.
   */
  protected override getResponseDeliveryRetainedBytes (
    commandName: IncomingRequestCommand,
    commandPayload: JsonType
  ): number {
    if (commandName !== OCPP16IncomingRequestCommand.TRIGGER_MESSAGE) return 0
    const targets = this.triggerMeterValuesReservations.get(
      commandPayload as OCPP16TriggerMessageRequest
    )
    return targets == null
      ? 0
      : Buffer.byteLength(JSON.stringify(targets.map(({ request }) => request)), 'utf8')
  }

  /**
   * Checks whether the given incoming request command is supported by the charging station.
   * @param chargingStation - Target charging station
   * @param commandName - Incoming request command to check
   * @returns Whether the command is supported
   */
  protected isIncomingRequestCommandSupported (
    chargingStation: ChargingStation,
    commandName: IncomingRequestCommand
  ): boolean {
    return isIncomingRequestCommandSupported(chargingStation, commandName)
  }

  protected override onResponseSendError (
    chargingStation: ChargingStation,
    commandName: IncomingRequestCommand,
    commandPayload: JsonType
  ): void {
    if (commandName === OCPP16IncomingRequestCommand.RESET) {
      this.pendingResetActions.delete(commandPayload as ResetRequest)
      return
    }
    if (commandName !== OCPP16IncomingRequestCommand.TRIGGER_MESSAGE) return
    const request = commandPayload as OCPP16TriggerMessageRequest
    const targets = this.triggerMeterValuesReservations.get(request)
    if (targets == null) return
    this.triggerMeterValuesReservations.delete(request)
    for (const target of targets) {
      this.releaseTriggeredMeterValueTarget(chargingStation, target, true)
    }
  }

  /**
   * Release resources held by the per-station state. Called by the
   * inherited `stop()` template BEFORE the base marks the WeakMap
   * entry `stopped: true`. Follow the abort-before-clear /
   * cancel-before-mark ordering documented on
   * {@link OCPP20IncomingRequestService.resetStationState}: abort
   * in-flight signals and cancel timers BEFORE the base template
   * marks the entry `stopped: true`. The AbortController reference
   * itself is left in place — the sealed stopped state persists in
   * the WeakMap until GC reclaims the ChargingStation, and any
   * still-unwinding handler's identity-guarded `finally`
   * (see {@link OCPP16StationState.activeDiagnosticsAbortController})
   * clears the fields on the sealed object without racing a
   * successor.
   * @param stationState - Per-station state to release.
   */
  protected override resetStationState (stationState: OCPP16StationState): void {
    stationState.activeDiagnosticsAbortController?.abort()
    this.cancelDeferredFirmwareUpdate(stationState)
    for (const target of stationState.triggeredMeterValueTargets ?? []) {
      this.triggerMeterValuesReservations.delete(target.triggerRequest)
      target.cancelled = true
      this.releaseTriggeredMeterValueTarget(undefined, target, true, stationState)
    }
  }

  private applyMutableConfigurationChange (
    chargingStation: ChargingStation,
    commandPayload: ChangeConfigurationRequest,
    keyToChange: ConfigurationKey,
    standardKey: OCPP16StandardParametersKey | undefined
  ): ChangeConfigurationResponse {
    const { key, value } = commandPayload
    if (
      standardKey != null &&
      integerConfigurationKeys.has(standardKey) &&
      !this.isIntegerConfigurationValueValid(value)
    ) {
      return OCPP16Constants.OCPP_CONFIGURATION_RESPONSE_REJECTED
    }
    if (this.isSupervisionUrlConfigurationRejected(chargingStation, keyToChange, value)) {
      return OCPP16Constants.OCPP_CONFIGURATION_RESPONSE_REJECTED
    }
    let valueChanged = false
    if (keyToChange.value !== value) {
      setConfigurationKeyValue(chargingStation, key, value, true)
      valueChanged = true
    }
    if (this.syncHeartbeatIntervalAlias(chargingStation, standardKey, value, valueChanged)) {
      chargingStation.restartHeartbeat()
    }
    if (standardKey === OCPP16StandardParametersKey.WebSocketPingInterval && valueChanged) {
      chargingStation.restartWebSocketPing()
    }
    if (
      standardKey === OCPP16StandardParametersKey.MeterValueSampleInterval &&
      chargingStation.getNumberOfRunningTransactions() > 0 &&
      valueChanged
    ) {
      this.restartUpdatedMeterValuesForRunningTransactions(chargingStation, value)
    }
    if (keyToChange.reboot === true) {
      return OCPP16Constants.OCPP_CONFIGURATION_RESPONSE_REBOOT_REQUIRED
    }
    return OCPP16Constants.OCPP_CONFIGURATION_RESPONSE_ACCEPTED
  }

  private buildTriggeredMeterValueTarget (
    chargingStation: ChargingStation,
    candidate: ResolvedTriggerMeterValueCandidate,
    commandPayload: OCPP16TriggerMessageRequest,
    reservedTargets: readonly TriggeredMeterValueTarget[]
  ): null | TriggeredMeterValueTarget {
    const delivery =
      candidate.transactionId != null
        ? TransactionMeterValueDeliveryBarrier.begin(
          candidate.connectorStatus,
          candidate.transactionId
        )
        : undefined
    if (candidate.transactionId != null && delivery == null) {
      this.settleTriggeredMeterValueTargets(reservedTargets)
      return null
    }
    try {
      const intervalState =
        candidate.transactionId != null
          ? captureTransactionIntervalState(candidate.connectorStatus)
          : undefined
      const builtMeterValue = buildMeterValue(chargingStation, {
        context: OCPP16MeterValueContext.TRIGGER,
        debug: false,
        identity: {
          advanceEnergy: true,
          connectorId: candidate.connectorId,
          snapshot: true,
        },
        interval: 0,
        measurandsKey: OCPP16StandardParametersKey.MeterValuesSampledData,
        transactionId: candidate.transactionId,
      })
      assertMeterValueBuilderResult(builtMeterValue, OCPPVersion.VERSION_16)
      const meterValue = builtMeterValue
      if (!isNotEmptyArray(meterValue.sampledValue)) {
        delivery?.settle(true)
        this.settleTriggeredMeterValueTargets(reservedTargets)
        return null
      }
      const publicKeyIncluded =
        candidate.transactionId != null &&
        OCPP16ServiceUtils.appendSignedUpdatedReadings(
          chargingStation,
          candidate.connectorId,
          candidate.transactionId,
          meterValue,
          OCPP16MeterValueContext.TRIGGER,
          false
        )
      const request: OCPP16MeterValuesRequest = {
        connectorId: candidate.connectorId,
        meterValue: [meterValue],
        ...(candidate.transactionId != null && { transactionId: candidate.transactionId }),
      }
      return {
        connectorStatus: candidate.connectorStatus,
        delivery,
        intervalState,
        publicKeyIncluded,
        request,
        transactionId: candidate.transactionId,
        triggerRequest: commandPayload,
      }
    } catch {
      delivery?.settle(true)
      this.settleTriggeredMeterValueTargets(reservedTargets)
      return null
    }
  }

  /**
   * Cancels the deferred `updateFirmwareSimulation` timer and clears
   * the handle. No-op when no timer is pending.
   * @param stationState - Per-station state carrying the timer handle.
   */
  private cancelDeferredFirmwareUpdate (stationState: OCPP16StationState): void {
    if (stationState.deferredFirmwareUpdateTimer != null) {
      clearTimeout(stationState.deferredFirmwareUpdateTimer)
      stationState.deferredFirmwareUpdateTimer = undefined
    }
  }

  private clearAllConnectorsChargingProfiles (
    chargingStation: ChargingStation,
    commandPayload: OCPP16ClearChargingProfileRequest
  ): boolean {
    let clearedCP = false
    for (const { connectorStatus } of chargingStation.iterateConnectors()) {
      const clearedConnectorCP = OCPP16ServiceUtils.clearChargingProfiles(
        chargingStation,
        commandPayload,
        requireOCPP16ChargingProfiles(connectorStatus.chargingProfiles)
      )
      if (clearedConnectorCP && !clearedCP) {
        clearedCP = true
      }
    }
    return clearedCP
  }

  private clearConnectorChargingProfiles (
    chargingStation: ChargingStation,
    connectorId: number,
    commandPayload: OCPP16ClearChargingProfileRequest
  ): OCPP16ClearChargingProfileResponse | undefined {
    if (!chargingStation.hasConnector(connectorId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestClearChargingProfile: Trying to clear a charging profile(s) to a non-existent connector id ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_CLEAR_CHARGING_PROFILE_RESPONSE_UNKNOWN
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (isNotEmptyArray(connectorStatus?.chargingProfiles)) {
      const { chargingProfilePurpose, id, stackLevel } = commandPayload
      if (id == null && chargingProfilePurpose == null && stackLevel == null) {
        connectorStatus.chargingProfiles = []
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.handleRequestClearChargingProfile: All charging profile(s) cleared on connector id ${connectorId.toString()}`
        )
        return OCPP16Constants.OCPP_CLEAR_CHARGING_PROFILE_RESPONSE_ACCEPTED
      }
      const clearedCP = OCPP16ServiceUtils.clearChargingProfiles(
        chargingStation,
        commandPayload,
        requireOCPP16ChargingProfiles(connectorStatus.chargingProfiles)
      )
      if (clearedCP) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.handleRequestClearChargingProfile: Matching charging profile(s) cleared on connector id ${connectorId.toString()}`
        )
        return OCPP16Constants.OCPP_CLEAR_CHARGING_PROFILE_RESPONSE_ACCEPTED
      }
    }
    return undefined
  }

  private collectAllConfigurationKeys (chargingStation: ChargingStation): GetConfigurationResponse {
    const configurationKey: OCPPConfigurationKey[] = []
    for (const configKey of chargingStation.ocppConfiguration?.configurationKey ?? []) {
      if (!OCPP16ServiceUtils.isConfigurationKeyVisible(configKey)) {
        continue
      }
      configurationKey.push({
        key: configKey.key,
        readonly: configKey.readonly,
        value: configKey.value,
      })
    }
    return { configurationKey, unknownKey: [] }
  }

  private collectSpecificConfigurationKeys (
    chargingStation: ChargingStation,
    keys: string[]
  ): GetConfigurationResponse {
    const configurationKey: OCPPConfigurationKey[] = []
    const unknownKey: string[] = []
    for (const k of keys) {
      const keyFound = getConfigurationKey(chargingStation, k, true)
      if (keyFound != null) {
        if (!OCPP16ServiceUtils.isConfigurationKeyVisible(keyFound)) {
          continue
        }
        configurationKey.push({
          key: keyFound.key,
          readonly: keyFound.readonly,
          value: keyFound.value,
        })
      } else {
        unknownKey.push(k)
      }
    }
    return { configurationKey, unknownKey }
  }

  private composeCompositeSchedule (
    chargingStation: ChargingStation,
    chargingProfiles: OCPP16ChargingProfile[],
    duration: number,
    connectorStatus: ConnectorStatus | undefined
  ): OCPP16ChargingSchedule | undefined {
    const currentDate = new Date()
    const compositeScheduleInterval: Interval = {
      end: addSeconds(currentDate, duration),
      start: currentDate,
    }
    let previousCompositeSchedule: OCPP16ChargingSchedule | undefined
    let compositeSchedule: OCPP16ChargingSchedule | undefined
    for (const chargingProfile of chargingProfiles) {
      this.normalizeChargingProfileScheduleFields(
        chargingStation,
        chargingProfile,
        connectorStatus,
        currentDate
      )
      if (
        !prepareChargingProfileKind(
          connectorStatus,
          chargingProfile,
          compositeScheduleInterval.start,
          chargingStation.logPrefix()
        )
      ) {
        continue
      }
      if (
        !canProceedChargingProfile(
          chargingProfile,
          compositeScheduleInterval.start,
          chargingStation.logPrefix()
        )
      ) {
        continue
      }
      compositeSchedule = OCPP16ServiceUtils.composeChargingSchedules(
        previousCompositeSchedule,
        chargingProfile.chargingSchedule,
        compositeScheduleInterval
      )
      previousCompositeSchedule = compositeSchedule
    }
    return compositeSchedule
  }

  private async handleDiagnosticsFtpUploadFailure (
    chargingStation: ChargingStation,
    ftpClient: Client,
    error: unknown
  ): Promise<GetDiagnosticsResponse> {
    if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
      ftpClient.close()
      return OCPP16Constants.OCPP_RESPONSE_EMPTY
    }
    await this.sendDiagnosticsStatusNotification(
      chargingStation,
      OCPP16DiagnosticsStatus.UploadFailed
    )
    if (chargingStation.stationInfo != null) {
      chargingStation.stationInfo.diagnosticsStatus = OCPP16DiagnosticsStatus.UploadFailed
    }
    ftpClient.close()
    const errorResponse: GetDiagnosticsResponse = OCPP16Constants.OCPP_RESPONSE_EMPTY
    return (
      handleIncomingRequestError<GetDiagnosticsResponse>(
        chargingStation,
        OCPP16IncomingRequestCommand.GET_DIAGNOSTICS,
        ensureError(error),
        { errorResponse }
      ) ?? errorResponse
    )
  }

  private async handleRequestCancelReservation (
    chargingStation: ChargingStation,
    commandPayload: OCPP16CancelReservationRequest
  ): Promise<GenericResponse> {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.Reservation,
        OCPP16IncomingRequestCommand.CANCEL_RESERVATION
      )
    ) {
      return OCPP16Constants.OCPP_CANCEL_RESERVATION_RESPONSE_REJECTED
    }
    try {
      const { reservationId } = commandPayload
      const reservation = chargingStation.getReservationBy('reservationId', reservationId)
      if (reservation == null) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.handleRequestCancelReservation: Reservation with id ${reservationId.toString()} does not exist on charging station`
        )
        return OCPP16Constants.OCPP_CANCEL_RESERVATION_RESPONSE_REJECTED
      }
      await chargingStation.removeReservation(
        reservation,
        ReservationTerminationReason.RESERVATION_CANCELED,
        () => this.isIncomingRequestDeliveryCurrent(chargingStation)
      )
      return OCPP16Constants.OCPP_CANCEL_RESERVATION_RESPONSE_ACCEPTED
    } catch (error) {
      const errorResponse: GenericResponse =
        OCPP16Constants.OCPP_CANCEL_RESERVATION_RESPONSE_REJECTED
      return (
        handleIncomingRequestError<GenericResponse>(
          chargingStation,
          OCPP16IncomingRequestCommand.CANCEL_RESERVATION,
          ensureError(error),
          { errorResponse }
        ) ?? errorResponse
      )
    }
  }

  private async handleRequestChangeAvailability (
    chargingStation: ChargingStation,
    commandPayload: OCPP16ChangeAvailabilityRequest
  ): Promise<OCPP16ChangeAvailabilityResponse> {
    const { connectorId, type } = commandPayload
    if (!chargingStation.hasConnector(connectorId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestChangeAvailability: Trying to change the availability of a non-existent connector id ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_REJECTED
    }
    const chargePointStatus: OCPP16ChargePointStatus =
      type === OCPP16AvailabilityType.Operative
        ? OCPP16ChargePointStatus.Available
        : OCPP16ChargePointStatus.Unavailable
    if (connectorId === 0) {
      const response = await OCPP16ServiceUtils.changeAvailability(
        chargingStation,
        chargingStation
          .iterateConnectors()
          .map(({ connectorId }) => connectorId)
          .toArray(),
        chargePointStatus,
        type,
        () => this.isIncomingRequestDeliveryCurrent(chargingStation)
      )
      return response
    } else if (
      connectorId > 0 &&
      (chargingStation.isChargingStationAvailable() ||
        (!chargingStation.isChargingStationAvailable() &&
          type === OCPP16AvailabilityType.Inoperative))
    ) {
      if (chargingStation.getConnectorStatus(connectorId)?.transactionStarted === true) {
        const connectorStatus = chargingStation.getConnectorStatus(connectorId)
        if (connectorStatus != null) {
          connectorStatus.availability = type
        }
        return OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_SCHEDULED
      }
      const connectorStatus = chargingStation.getConnectorStatus(connectorId)
      if (connectorStatus != null) {
        connectorStatus.availability = type
      }
      await sendAndSetConnectorStatus(
        chargingStation,
        { connectorId, status: chargePointStatus },
        {
          isOperationCurrent: () => this.isIncomingRequestDeliveryCurrent(chargingStation),
          send: true,
          waitForResponse: false,
        }
      )
      return OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_ACCEPTED
    }
    return OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_REJECTED
  }

  private handleRequestChangeConfiguration (
    chargingStation: ChargingStation,
    commandPayload: ChangeConfigurationRequest
  ): ChangeConfigurationResponse {
    const { key } = commandPayload
    const keyToChange = getConfigurationKey(chargingStation, key, true)
    const standardKey = getEnumStringValue(OCPP16StandardParametersKey, keyToChange?.key)
    if (keyToChange?.readonly === true) {
      return OCPP16Constants.OCPP_CONFIGURATION_RESPONSE_REJECTED
    } else if (keyToChange?.readonly === false) {
      return this.applyMutableConfigurationChange(
        chargingStation,
        commandPayload,
        keyToChange,
        standardKey
      )
    }
    return OCPP16Constants.OCPP_CONFIGURATION_RESPONSE_NOT_SUPPORTED
  }

  private handleRequestClearCache (chargingStation: ChargingStation): ClearCacheResponse {
    const idTagsFile =
      chargingStation.stationInfo != null ? getIdTagsFile(chargingStation.stationInfo) : undefined
    if (idTagsFile != null && chargingStation.idTagsCache.deleteIdTags(idTagsFile)) {
      return OCPPConstants.OCPP_RESPONSE_ACCEPTED
    }
    return OCPPConstants.OCPP_RESPONSE_REJECTED
  }

  private handleRequestClearChargingProfile (
    chargingStation: ChargingStation,
    commandPayload: OCPP16ClearChargingProfileRequest
  ): OCPP16ClearChargingProfileResponse {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.SmartCharging,
        OCPP16IncomingRequestCommand.CLEAR_CHARGING_PROFILE
      )
    ) {
      return OCPP16Constants.OCPP_CLEAR_CHARGING_PROFILE_RESPONSE_UNKNOWN
    }
    const { connectorId } = commandPayload
    if (connectorId != null) {
      const clearedResponse = this.clearConnectorChargingProfiles(
        chargingStation,
        connectorId,
        commandPayload
      )
      if (clearedResponse != null) return clearedResponse
    } else if (this.clearAllConnectorsChargingProfiles(chargingStation, commandPayload)) {
      return OCPP16Constants.OCPP_CLEAR_CHARGING_PROFILE_RESPONSE_ACCEPTED
    }
    return OCPP16Constants.OCPP_CLEAR_CHARGING_PROFILE_RESPONSE_UNKNOWN
  }

  private handleRequestDataTransfer (
    chargingStation: ChargingStation,
    commandPayload: OCPP16DataTransferRequest
  ): OCPP16DataTransferResponse {
    const { vendorId } = commandPayload
    try {
      if (vendorId !== chargingStation.stationInfo?.chargePointVendor) {
        return OCPP16Constants.OCPP_DATA_TRANSFER_RESPONSE_UNKNOWN_VENDOR_ID
      }
      // OCPP 1.6 §4.3: `UnknownMessageId` is reserved for the case where the
      // vendor is known but the messageId is not recognized by the Charge
      // Point. The simulator does not maintain a per-vendor messageId
      // registry, so any messageId (including undefined) is accepted when
      // the vendor matches.
      return OCPP16Constants.OCPP_DATA_TRANSFER_RESPONSE_ACCEPTED
    } catch (error) {
      const errorResponse: OCPP16DataTransferResponse =
        OCPP16Constants.OCPP_DATA_TRANSFER_RESPONSE_REJECTED
      return (
        handleIncomingRequestError<OCPP16DataTransferResponse>(
          chargingStation,
          OCPP16IncomingRequestCommand.DATA_TRANSFER,
          ensureError(error),
          { errorResponse }
        ) ?? errorResponse
      )
    }
  }

  private handleRequestGetCompositeSchedule (
    chargingStation: ChargingStation,
    commandPayload: OCPP16GetCompositeScheduleRequest
  ): OCPP16GetCompositeScheduleResponse {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.SmartCharging,
        OCPP16IncomingRequestCommand.GET_COMPOSITE_SCHEDULE
      )
    ) {
      return OCPP16Constants.OCPP_RESPONSE_REJECTED
    }
    const { chargingRateUnit, connectorId, duration } = commandPayload
    if (!chargingStation.hasConnector(connectorId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetCompositeSchedule: Trying to get composite schedule to a non-existent connector id ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_RESPONSE_REJECTED
    }
    if (connectorId === 0) {
      if (chargingRateUnit != null) {
        logger.warn(
          `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetCompositeSchedule: Get composite schedule with a specified rate unit is not yet supported, no conversion will be done`
        )
      }
      const allChargingProfiles: OCPP16ChargingProfile[] = []
      for (const { connectorId: aggregatedConnectorId } of chargingStation.iterateConnectors()) {
        allChargingProfiles.push(
          ...getConnectorChargingProfiles(chargingStation, aggregatedConnectorId).filter(
            isOCPP16ChargingProfile
          )
        )
      }
      if (isEmpty(allChargingProfiles)) {
        return OCPP16Constants.OCPP_RESPONSE_REJECTED
      }
      const compositeSchedule = this.composeCompositeSchedule(
        chargingStation,
        allChargingProfiles,
        duration,
        undefined
      )
      if (compositeSchedule != null) {
        return {
          chargingSchedule: compositeSchedule,
          connectorId: 0,
          scheduleStart: compositeSchedule.startSchedule,
          status: GenericStatus.Accepted,
        }
      }
      return OCPP16Constants.OCPP_RESPONSE_REJECTED
    }
    if (chargingRateUnit != null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetCompositeSchedule: Get composite schedule with a specified rate unit is not yet supported, no conversion will be done`
      )
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (
      isEmpty(connectorStatus?.chargingProfiles) &&
      isEmpty(chargingStation.getConnectorStatus(0)?.chargingProfiles)
    ) {
      return OCPP16Constants.OCPP_RESPONSE_REJECTED
    }
    const chargingProfiles = getConnectorChargingProfiles(chargingStation, connectorId).filter(
      isOCPP16ChargingProfile
    )
    const compositeSchedule = this.composeCompositeSchedule(
      chargingStation,
      chargingProfiles,
      duration,
      connectorStatus
    )
    if (compositeSchedule != null) {
      return {
        chargingSchedule: compositeSchedule,
        connectorId,
        scheduleStart: compositeSchedule.startSchedule,
        status: GenericStatus.Accepted,
      }
    }
    return OCPP16Constants.OCPP_RESPONSE_REJECTED
  }

  private handleRequestGetConfiguration (
    chargingStation: ChargingStation,
    commandPayload: GetConfigurationRequest
  ): GetConfigurationResponse {
    const { key } = commandPayload
    if (key == null || isEmpty(key)) {
      return this.collectAllConfigurationKeys(chargingStation)
    }
    if (isNotEmptyArray(key)) {
      return this.collectSpecificConfigurationKeys(chargingStation, key)
    }
    return { configurationKey: [], unknownKey: [] }
  }

  private async handleRequestGetDiagnostics (
    chargingStation: ChargingStation,
    commandPayload: GetDiagnosticsRequest
  ): Promise<GetDiagnosticsResponse> {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.FirmwareManagement,
        OCPP16IncomingRequestCommand.GET_DIAGNOSTICS
      )
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Cannot get diagnostics: feature profile not supported`
      )
      return OCPP16Constants.OCPP_RESPONSE_EMPTY
    }
    const { location } = commandPayload
    const uri = new URL(location)
    if (!uri.protocol.startsWith('ftp:')) {
      return this.handleUnsupportedDiagnosticsProtocol(chargingStation, uri)
    }
    const logConfiguration = Configuration.getConfigurationSection<LogConfiguration>(
      ConfigurationSection.log
    )
    if (logConfiguration.file == null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Cannot get diagnostics: log file not configured`
      )
      return OCPP16Constants.OCPP_RESPONSE_EMPTY
    }
    const fileName = `${chargingStation.stationInfo?.chargingStationId}_logs.tar.gz`
    this.uploadDiagnosticsArchiveViaFtpLifecycle(chargingStation, uri).catch((error: unknown) => {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Error while uploading diagnostics:`,
        error
      )
    })
    return { fileName }
  }

  /**
   * Handles OCPP 1.6 GetLocalListVersion request from Central System.
   * Returns the version number of the local authorization list.
   * @param chargingStation - The charging station instance processing the request
   * @returns GetLocalListVersionResponse with list version
   */
  private handleRequestGetLocalListVersion (
    chargingStation: ChargingStation
  ): OCPP16GetLocalListVersionResponse {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.LocalAuthListManagement,
        OCPP16IncomingRequestCommand.GET_LOCAL_LIST_VERSION
      )
    ) {
      return OCPP16Constants.OCPP_GET_LOCAL_LIST_VERSION_RESPONSE_NOT_SUPPORTED
    }
    try {
      const authService = OCPPAuthServiceFactory.getInstance(chargingStation)
      const manager = authService.getLocalAuthListManager()
      if (manager == null) {
        return OCPP16Constants.OCPP_GET_LOCAL_LIST_VERSION_RESPONSE_NOT_SUPPORTED
      }
      return { listVersion: manager.getVersion() }
    } catch (error) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetLocalListVersion: Error getting version:`,
        error
      )
      return OCPP16Constants.OCPP_GET_LOCAL_LIST_VERSION_RESPONSE_NOT_SUPPORTED
    }
  }

  /**
   * Handles OCPP 1.6 RemoteStartTransaction request from Central System
   * Initiates charging transaction on specified or available connector
   * @param chargingStation - The charging station instance processing the request
   * @param commandPayload - RemoteStartTransaction request payload with connector and ID tag
   * @returns Promise resolving to GenericResponse indicating operation success or failure
   */
  private async handleRequestRemoteStartTransaction (
    chargingStation: ChargingStation,
    commandPayload: RemoteStartTransactionRequest
  ): Promise<GenericResponse> {
    this.selectRemoteStartTransactionConnector(chargingStation, commandPayload)
    if (commandPayload.connectorId == null) {
      logger.debug(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestRemoteStartTransaction: Remote start transaction REJECTED on ${
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          chargingStation.stationInfo?.chargingStationId
        }, idTag '${truncateId(commandPayload.idTag)}': no available connector found`
      )
      return OCPP16Constants.OCPP_RESPONSE_REJECTED
    }
    const { chargingProfile, connectorId: transactionConnectorId, idTag } = commandPayload
    if (!chargingStation.hasConnector(transactionConnectorId)) {
      return this.notifyRemoteStartTransactionRejected(
        chargingStation,
        transactionConnectorId,
        idTag
      )
    }
    if (
      chargingStation.getConnectorStatus(transactionConnectorId)?.status ===
      OCPP16ChargePointStatus.Finishing
    ) {
      return this.notifyRemoteStartTransactionRejected(
        chargingStation,
        transactionConnectorId,
        idTag
      )
    }
    if (
      !chargingStation.isChargingStationAvailable() ||
      !chargingStation.isConnectorAvailable(transactionConnectorId)
    ) {
      return this.notifyRemoteStartTransactionRejected(
        chargingStation,
        transactionConnectorId,
        idTag
      )
    }
    // idTag authorization check required
    if (
      chargingStation.getAuthorizeRemoteTxRequests() &&
      !(await isIdTagAuthorized(
        chargingStation,
        transactionConnectorId,
        idTag,
        AuthContext.REMOTE_START
      ))
    ) {
      return this.notifyRemoteStartTransactionRejected(
        chargingStation,
        transactionConnectorId,
        idTag
      )
    }
    if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
      return OCPP16Constants.OCPP_RESPONSE_REJECTED
    }
    if (
      chargingProfile != null &&
      !this.isRemoteStartTransactionChargingProfileValid(chargingStation, chargingProfile)
    ) {
      return this.notifyRemoteStartTransactionRejected(
        chargingStation,
        transactionConnectorId,
        idTag
      )
    }
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleRequestRemoteStartTransaction: Remote start transaction ACCEPTED on ${
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        chargingStation.stationInfo?.chargingStationId
      }#${transactionConnectorId.toString()}, idTag '${truncateId(idTag)}'`
    )
    return OCPP16Constants.OCPP_RESPONSE_ACCEPTED
  }

  private handleRequestRemoteStopTransaction (
    chargingStation: ChargingStation,
    commandPayload: RemoteStopTransactionRequest
  ): GenericResponse {
    const { transactionId } = commandPayload
    if (chargingStation.getConnectorIdByTransactionId(transactionId) != null) {
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestRemoteStopTransaction: Remote stop transaction ACCEPTED for transactionId '${transactionId.toString()}'`
      )
      return OCPP16Constants.OCPP_RESPONSE_ACCEPTED
    }
    logger.warn(
      `${chargingStation.logPrefix()} ${moduleName}.handleRequestRemoteStopTransaction: Remote stop transaction REJECTED for transactionId '${transactionId.toString()}'`
    )
    return OCPP16Constants.OCPP_RESPONSE_REJECTED
  }

  private async handleRequestReserveNow (
    chargingStation: ChargingStation,
    commandPayload: OCPP16ReserveNowRequest
  ): Promise<OCPP16ReserveNowResponse> {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.Reservation,
        OCPP16IncomingRequestCommand.RESERVE_NOW
      )
    ) {
      return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
    }
    commandPayload.expiryDate = convertToDate(commandPayload.expiryDate) ?? new Date()
    const { connectorId, idTag } = commandPayload
    if (!chargingStation.hasConnector(connectorId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestReserveNow: Trying to reserve a non-existent connector id ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
    }
    if (connectorId > 0 && !chargingStation.isConnectorAvailable(connectorId)) {
      return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
    }
    if (connectorId === 0 && !chargingStation.getReserveConnectorZeroSupported()) {
      return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
    }
    if (!(await isIdTagAuthorized(chargingStation, connectorId, idTag, AuthContext.RESERVATION))) {
      return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
    }
    if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
      return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus == null) {
      return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
    }
    resetAuthorizeConnectorStatus(connectorStatus)
    try {
      await removeExpiredReservations(chargingStation, () =>
        this.isIncomingRequestDeliveryCurrent(chargingStation)
      )
      if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
        return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
      }
      return await this.resolveReserveNowResponse(chargingStation, commandPayload, connectorStatus)
    } catch (error) {
      const errorConnectorStatus = chargingStation.getConnectorStatus(connectorId)
      if (errorConnectorStatus != null) {
        errorConnectorStatus.status = OCPP16ChargePointStatus.Available
      }
      const errorResponse: OCPP16ReserveNowResponse =
        OCPP16Constants.OCPP_RESERVATION_RESPONSE_FAULTED
      return (
        handleIncomingRequestError<OCPP16ReserveNowResponse>(
          chargingStation,
          OCPP16IncomingRequestCommand.RESERVE_NOW,
          ensureError(error),
          { errorResponse }
        ) ?? errorResponse
      )
    }
  }

  /**
   * Handles incoming Reset request and initiates station reset
   * @param chargingStation - The charging station instance processing the request
   * @param commandPayload - Reset request payload containing reset type
   * @returns OCPP response indicating acceptance of the reset request
   */
  private handleRequestReset (
    chargingStation: ChargingStation,
    commandPayload: ResetRequest
  ): GenericResponse {
    const resetType = getEnumStringValue(ResetType, commandPayload.type)
    if (resetType == null) {
      throw new OCPPError(
        ErrorType.FORMAT_VIOLATION,
        `Invalid Reset type '${commandPayload.type}'`,
        OCPP16IncomingRequestCommand.RESET
      )
    }
    const reason =
      resetType === ResetType.HARD
        ? OCPP16StopTransactionReason.HARD_RESET
        : OCPP16StopTransactionReason.SOFT_RESET
    const graceful = reason === OCPP16StopTransactionReason.SOFT_RESET
    this.pendingResetActions.set(commandPayload, async lifecycleSignal => {
      if (chargingStation.lifecycleAbortSignal !== lifecycleSignal || lifecycleSignal.aborted) {
        return
      }
      await chargingStation.reset(reason, graceful)
    })
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.handleRequestReset: ${resetType} reset request received, simulating it. The station will be back online in ${formatDurationMilliSeconds(
        chargingStation.stationInfo?.resetTime ?? 0
      )}`
    )
    return OCPP16Constants.OCPP_RESPONSE_ACCEPTED
  }

  private handleRequestSendLocalList (
    chargingStation: ChargingStation,
    commandPayload: OCPP16SendLocalListRequest
  ): OCPP16SendLocalListResponse {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.LocalAuthListManagement,
        OCPP16IncomingRequestCommand.SEND_LOCAL_LIST
      )
    ) {
      return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_NOT_SUPPORTED
    }
    try {
      const authService = OCPPAuthServiceFactory.getInstance(chargingStation)
      if (!chargingStation.getLocalAuthListEnabled()) {
        return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_FAILED
      }
      const manager = authService.getLocalAuthListManager()
      if (manager == null) {
        return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_FAILED
      }
      if (commandPayload.listVersion <= 0) {
        return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_FAILED
      }
      const sendLocalListMaxLength = getConfigurationKey(
        chargingStation,
        OCPP16StandardParametersKey.SendLocalListMaxLength
      )
      if (sendLocalListMaxLength?.value != null) {
        const maxLength = convertToIntOrNaN(sendLocalListMaxLength.value)
        if (
          Number.isInteger(maxLength) &&
          maxLength > 0 &&
          commandPayload.localAuthorizationList != null &&
          commandPayload.localAuthorizationList.length > maxLength
        ) {
          return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_FAILED
        }
      }
      const { listVersion, localAuthorizationList, updateType } = commandPayload
      if (updateType === OCPP16UpdateType.Full) {
        const entries = (localAuthorizationList ?? []).map(item => ({
          expiryDate:
            item.idTagInfo?.expiryDate != null
              ? convertToDate(item.idTagInfo.expiryDate)
              : undefined,
          identifier: item.idTag,
          parentId: item.idTagInfo?.parentIdTag,
          status: item.idTagInfo?.status ?? OCPP16AuthorizationStatus.INVALID,
        }))
        manager.setEntries(entries, listVersion)
      } else {
        // OCPP 1.6 §5.15: For differential updates, version must be greater than current
        const currentVersion = manager.getVersion()
        if (listVersion <= currentVersion) {
          return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_VERSION_MISMATCH
        }
        const diffEntries: DifferentialAuthEntry[] = (localAuthorizationList ?? []).map(item => ({
          expiryDate:
            item.idTagInfo?.expiryDate != null
              ? convertToDate(item.idTagInfo.expiryDate)
              : undefined,
          identifier: item.idTag,
          parentId: item.idTagInfo?.parentIdTag,
          status: item.idTagInfo?.status,
        }))
        manager.applyDifferentialUpdate(diffEntries, listVersion)
      }
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestSendLocalList: Local auth list updated (${updateType}), version=${String(listVersion)}`
      )
      return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_ACCEPTED
    } catch (error) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestSendLocalList: Error updating local auth list:`,
        error
      )
      return OCPP16Constants.OCPP_SEND_LOCAL_LIST_RESPONSE_FAILED
    }
  }

  private handleRequestSetChargingProfile (
    chargingStation: ChargingStation,
    commandPayload: SetChargingProfileRequest
  ): SetChargingProfileResponse {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.SmartCharging,
        OCPP16IncomingRequestCommand.SET_CHARGING_PROFILE
      )
    ) {
      return OCPP16Constants.OCPP_SET_CHARGING_PROFILE_RESPONSE_NOT_SUPPORTED
    }
    const { connectorId, csChargingProfiles } = commandPayload
    if (!chargingStation.hasConnector(connectorId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestSetChargingProfile: Trying to set charging profile(s) to a non-existent connector id ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_SET_CHARGING_PROFILE_RESPONSE_REJECTED
    }
    if (
      csChargingProfiles.chargingProfilePurpose ===
        OCPP16ChargingProfilePurposeType.CHARGE_POINT_MAX_PROFILE &&
      connectorId !== 0
    ) {
      return OCPP16Constants.OCPP_SET_CHARGING_PROFILE_RESPONSE_REJECTED
    }
    if (
      csChargingProfiles.chargingProfilePurpose === OCPP16ChargingProfilePurposeType.TX_PROFILE &&
      connectorId === 0
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestSetChargingProfile: Trying to set transaction charging profile(s) on connector ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_SET_CHARGING_PROFILE_RESPONSE_REJECTED
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (
      csChargingProfiles.chargingProfilePurpose === OCPP16ChargingProfilePurposeType.TX_PROFILE &&
      connectorId > 0 &&
      connectorStatus?.transactionStarted === false
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestSetChargingProfile: Trying to set transaction charging profile(s) on connector ${connectorId.toString()} without a started transaction`
      )
      return OCPP16Constants.OCPP_SET_CHARGING_PROFILE_RESPONSE_REJECTED
    }
    if (
      csChargingProfiles.chargingProfilePurpose === OCPP16ChargingProfilePurposeType.TX_PROFILE &&
      connectorId > 0 &&
      connectorStatus?.transactionStarted === true &&
      csChargingProfiles.transactionId != null &&
      csChargingProfiles.transactionId !== connectorStatus.transactionId
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestSetChargingProfile: Trying to set transaction charging profile(s) on connector ${connectorId.toString()} with a different transaction id ${csChargingProfiles.transactionId.toString()} than the started transaction id ${connectorStatus.transactionId?.toString() ?? 'unknown'}`
      )
      return OCPP16Constants.OCPP_SET_CHARGING_PROFILE_RESPONSE_REJECTED
    }
    OCPP16ServiceUtils.setChargingProfile(chargingStation, connectorId, csChargingProfiles)
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.handleRequestSetChargingProfile: Charging profile(s) set on connector id ${connectorId.toString()}: %j`,
      csChargingProfiles
    )
    return OCPP16Constants.OCPP_SET_CHARGING_PROFILE_RESPONSE_ACCEPTED
  }

  private handleRequestTriggerMessage (
    chargingStation: ChargingStation,
    commandPayload: OCPP16TriggerMessageRequest
  ): OCPP16TriggerMessageResponse {
    const { connectorId, requestedMessage } = commandPayload
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.RemoteTrigger,
        OCPP16IncomingRequestCommand.TRIGGER_MESSAGE
      ) ||
      !isMessageTriggerSupported(chargingStation, requestedMessage)
    ) {
      return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_NOT_IMPLEMENTED
    }
    if (
      connectorId != null &&
      !isConnectorIdValid(
        chargingStation,
        OCPP16IncomingRequestCommand.TRIGGER_MESSAGE,
        connectorId
      )
    ) {
      return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_REJECTED
    }
    switch (requestedMessage) {
      case OCPP16MessageTrigger.BootNotification:
      case OCPP16MessageTrigger.DiagnosticsStatusNotification:
      case OCPP16MessageTrigger.FirmwareStatusNotification:
      case OCPP16MessageTrigger.Heartbeat:
      case OCPP16MessageTrigger.StatusNotification:
        return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_ACCEPTED
      case OCPP16MessageTrigger.MeterValues:
        return this.handleTriggerMeterValues(chargingStation, commandPayload)
      default:
        return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_NOT_IMPLEMENTED
    }
  }

  private async handleRequestUnlockConnector (
    chargingStation: ChargingStation,
    commandPayload: UnlockConnectorRequest
  ): Promise<UnlockConnectorResponse> {
    const { connectorId } = commandPayload
    if (!chargingStation.hasConnector(connectorId)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestUnlockConnector: Trying to unlock a non-existent connector id ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_RESPONSE_UNLOCK_NOT_SUPPORTED
    }
    if (connectorId === 0) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestUnlockConnector: Trying to unlock connector id ${connectorId.toString()}`
      )
      return OCPP16Constants.OCPP_RESPONSE_UNLOCK_NOT_SUPPORTED
    }
    if (chargingStation.getConnectorStatus(connectorId)?.transactionStarted === true) {
      try {
        const stopResponse = await OCPP16ServiceUtils.stopTransactionOnConnector(
          chargingStation,
          connectorId,
          OCPP16StopTransactionReason.UNLOCK_COMMAND
        )
        if (stopResponse.idTagInfo?.status === OCPP16AuthorizationStatus.ACCEPTED) {
          return OCPP16Constants.OCPP_RESPONSE_UNLOCKED
        }
      } catch (error) {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.handleRequestUnlockConnector: Error while stopping transaction on connector ${connectorId.toString()}:`,
          error
        )
      }
      return OCPP16Constants.OCPP_RESPONSE_UNLOCK_FAILED
    }
    await sendAndSetConnectorStatus(
      chargingStation,
      { connectorId, status: OCPP16ChargePointStatus.Available },
      {
        isOperationCurrent: () => this.isIncomingRequestDeliveryCurrent(chargingStation),
        send: true,
        waitForResponse: false,
      }
    )
    if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
      return OCPP16Constants.OCPP_RESPONSE_UNLOCK_FAILED
    }
    chargingStation.unlockConnector(connectorId)
    return OCPP16Constants.OCPP_RESPONSE_UNLOCKED
  }

  private handleRequestUpdateFirmware (
    chargingStation: ChargingStation,
    commandPayload: OCPP16UpdateFirmwareRequest
  ): OCPP16UpdateFirmwareResponse {
    if (
      !OCPP16ServiceUtils.checkFeatureProfile(
        chargingStation,
        OCPP16SupportedFeatureProfiles.FirmwareManagement,
        OCPP16IncomingRequestCommand.UPDATE_FIRMWARE
      )
    ) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestUpdateFirmware: Cannot simulate firmware update: feature profile not supported`
      )
      return OCPP16Constants.OCPP_RESPONSE_EMPTY
    }
    commandPayload.retrieveDate = convertToDate(commandPayload.retrieveDate) ?? new Date()
    if (this.getStationState(chargingStation)?.firmwareUpdateInProgress === true) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestUpdateFirmware: Cannot simulate firmware update: firmware update is already in progress`
      )
      return OCPP16Constants.OCPP_RESPONSE_EMPTY
    }
    return OCPP16Constants.OCPP_RESPONSE_EMPTY
  }

  private handleTriggerMeterValues (
    chargingStation: ChargingStation,
    commandPayload: OCPP16TriggerMessageRequest
  ): OCPP16TriggerMessageResponse {
    const { connectorId } = commandPayload
    const resolvedCandidates = this.resolveTriggerMeterValueCandidates(chargingStation, connectorId)
    if (resolvedCandidates == null) {
      return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_REJECTED
    }
    const targets: TriggeredMeterValueTarget[] = []
    for (const candidate of resolvedCandidates) {
      const target = this.buildTriggeredMeterValueTarget(
        chargingStation,
        candidate,
        commandPayload,
        targets
      )
      if (target == null) {
        return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_REJECTED
      }
      targets.push(target)
    }
    const stationState = this.getOrCreateStationState(chargingStation)
    if (stationState.stopped === true) {
      this.settleTriggeredMeterValueTargets(targets)
      return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_REJECTED
    }
    stationState.triggeredMeterValueTargets ??= new Set()
    for (const target of targets) {
      const pendingTransactionIds =
        this.pendingTriggeredMeterValues.get(target.connectorStatus) ?? new Set()
      pendingTransactionIds.add(target.transactionId)
      this.pendingTriggeredMeterValues.set(target.connectorStatus, pendingTransactionIds)
      stationState.triggeredMeterValueTargets.add(target)
    }
    this.triggerMeterValuesReservations.set(commandPayload, targets)
    return OCPP16Constants.OCPP_TRIGGER_MESSAGE_RESPONSE_ACCEPTED
  }

  private async handleUnsupportedDiagnosticsProtocol (
    chargingStation: ChargingStation,
    uri: URL
  ): Promise<GetDiagnosticsResponse> {
    logger.warn(
      `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Unsupported protocol ${
        uri.protocol
      } to transfer the diagnostic logs archive`
    )
    this.sendDiagnosticsStatusNotification(
      chargingStation,
      OCPP16DiagnosticsStatus.UploadFailed
    ).catch((error: unknown) => {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Error while sending diagnostics status:`,
        error
      )
    })
    if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
      return OCPP16Constants.OCPP_RESPONSE_EMPTY
    }
    if (chargingStation.stationInfo != null) {
      chargingStation.stationInfo.diagnosticsStatus = OCPP16DiagnosticsStatus.UploadFailed
    }
    return OCPP16Constants.OCPP_RESPONSE_EMPTY
  }

  private isIntegerConfigurationValueValid (value: string): boolean {
    // convertToInt would truncate '1.5' → 1 and throw on ''/'abc'; Number() instead yields a non-integer
    // float or NaN that !Number.isInteger rejects, and isNotEmptyString rejects '' (Number('') === 0 would otherwise pass).
    const numValue = Number(value)
    return isNotEmptyString(value) && Number.isInteger(numValue) && numValue >= 0
  }

  private isRemoteStartTransactionChargingProfileValid (
    chargingStation: ChargingStation,
    chargingProfile: OCPP16ChargingProfile
  ): boolean {
    const valid =
      chargingProfile.chargingProfilePurpose === OCPP16ChargingProfilePurposeType.TX_PROFILE &&
      chargingProfile.transactionId == null
    if (!valid) {
      logger.debug(
        `${chargingStation.logPrefix()} ${moduleName}.isRemoteStartTransactionChargingProfileValid: Not allowed to set ${
          chargingProfile.chargingProfilePurpose
        } charging profile(s)${chargingProfile.transactionId != null ? ' with transactionId set' : ''} at remote start transaction`
      )
    }
    return valid
  }

  private isSupervisionUrlConfigurationRejected (
    chargingStation: ChargingStation,
    keyToChange: OCPPConfigurationKey,
    value: string
  ): boolean {
    // The supervision URL key is dialed by the WebSocket client on reconnect;
    // reject a value it cannot dial instead of persisting it.
    return (
      isSupervisionOcppKeyActive(chargingStation) &&
      keyToChange.key === chargingStation.stationInfo.supervisionUrlOcppKey &&
      !isSupportedSupervisionUrl(value)
    )
  }

  /**
   * Normalizes the schedule fields of a charging profile before composition.
   * @param chargingStation - Station used for the log prefix.
   * @param chargingProfile - Profile whose schedule fields are normalized in place.
   * @param connectorStatus - Connector status providing the transaction start fallback.
   * @param currentDate - Current date used as the start schedule fallback.
   */
  private normalizeChargingProfileScheduleFields (
    chargingStation: ChargingStation,
    chargingProfile: OCPP16ChargingProfile,
    connectorStatus: ConnectorStatus | undefined,
    currentDate: Date
  ): void {
    if (chargingProfile.chargingSchedule.startSchedule == null) {
      logger.debug(
        `${chargingStation.logPrefix()} ${moduleName}.composeCompositeSchedule: Charging profile id ${chargingProfile.chargingProfileId.toString()} has no startSchedule defined. Trying to set it to the ${connectorStatus != null ? 'connector current transaction start date' : 'current date'}`
      )
      chargingProfile.chargingSchedule.startSchedule =
        connectorStatus != null ? connectorStatus.transactionStart : currentDate
    }
    if (!isDate(chargingProfile.chargingSchedule.startSchedule)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.composeCompositeSchedule: Charging profile id ${chargingProfile.chargingProfileId.toString()} startSchedule property is not a Date instance. Trying to convert it to a Date instance`
      )
      chargingProfile.chargingSchedule.startSchedule = convertToDate(
        chargingProfile.chargingSchedule.startSchedule
      )
    }
    if (
      chargingProfile.chargingSchedule.duration == null &&
      chargingProfile.chargingSchedule.startSchedule != null
    ) {
      logger.debug(
        `${chargingStation.logPrefix()} ${moduleName}.composeCompositeSchedule: Charging profile id ${chargingProfile.chargingProfileId.toString()} has no duration defined and will be set to the maximum time allowed`
      )
      chargingProfile.chargingSchedule.duration = differenceInSeconds(
        maxTime,
        chargingProfile.chargingSchedule.startSchedule
      )
    }
  }

  private notifyRemoteStartTransactionRejected (
    chargingStation: ChargingStation,
    connectorId: number,
    idTag: string
  ): GenericResponse {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.notifyRemoteStartTransactionRejected: Remote start transaction REJECTED on ${
        chargingStation.stationInfo?.chargingStationId ?? 'unknown'
      }#${connectorId.toString()}, idTag '${truncateId(idTag)}', availability '${
        connectorStatus?.availability ?? 'unknown'
      }', status '${connectorStatus?.status ?? 'unknown'}'`
    )
    return OCPP16Constants.OCPP_RESPONSE_REJECTED
  }

  private releaseTriggeredMeterValueTarget (
    chargingStation: ChargingStation | undefined,
    target: TriggeredMeterValueTarget,
    definitivelyRejected: boolean,
    stationState = chargingStation == null ? undefined : this.getStationState(chargingStation)
  ): void {
    if (target.reservationReleased === true) return
    target.reservationReleased = true
    target.delivery?.settle(definitivelyRejected)
    const pendingTransactionIds = this.pendingTriggeredMeterValues.get(target.connectorStatus)
    pendingTransactionIds?.delete(target.transactionId)
    if (isEmpty(pendingTransactionIds)) {
      this.pendingTriggeredMeterValues.delete(target.connectorStatus)
    }
    stationState?.triggeredMeterValueTargets?.delete(target)
    if (stationState != null && isEmpty(stationState.triggeredMeterValueTargets)) {
      delete stationState.triggeredMeterValueTargets
    }
  }

  /**
   * Resolves the ReserveNow response from the connector status, adding the reservation when the connector is reservable
   * @param chargingStation - The charging station instance processing the request
   * @param commandPayload - ReserveNow request payload
   * @param connectorStatus - Status of the connector being reserved
   * @returns OCPP response indicating the reservation outcome
   */
  private async resolveReserveNowResponse (
    chargingStation: ChargingStation,
    commandPayload: OCPP16ReserveNowRequest,
    connectorStatus: ConnectorStatus
  ): Promise<OCPP16ReserveNowResponse> {
    const { connectorId, idTag, reservationId } = commandPayload
    let response: OCPP16ReserveNowResponse
    switch (connectorStatus.status) {
      case OCPP16ChargePointStatus.Charging:
      case OCPP16ChargePointStatus.Finishing:
      case OCPP16ChargePointStatus.Preparing:
      case OCPP16ChargePointStatus.SuspendedEV:
      case OCPP16ChargePointStatus.SuspendedEVSE:
        response = OCPP16Constants.OCPP_RESERVATION_RESPONSE_OCCUPIED
        break
      case OCPP16ChargePointStatus.Faulted:
        response = OCPP16Constants.OCPP_RESERVATION_RESPONSE_FAULTED
        break
      case OCPP16ChargePointStatus.Unavailable:
        response = OCPP16Constants.OCPP_RESERVATION_RESPONSE_UNAVAILABLE
        break
      case OCPP16ChargePointStatus.Reserved:
        if (!chargingStation.isConnectorReservable(reservationId, idTag, connectorId)) {
          response = OCPP16Constants.OCPP_RESERVATION_RESPONSE_OCCUPIED
          break
        }
      // eslint-disable-next-line no-fallthrough -- intentional fall-through when the connector-scoped reservability check passes: continue to the connector-agnostic check
      default:
        if (!chargingStation.isConnectorReservable(reservationId, idTag)) {
          response = OCPP16Constants.OCPP_RESERVATION_RESPONSE_OCCUPIED
          break
        }
        if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
          return OCPP16Constants.OCPP_RESERVATION_RESPONSE_REJECTED
        }
        await chargingStation.addReservation(
          {
            id: commandPayload.reservationId,
            ...commandPayload,
          },
          () => this.isIncomingRequestDeliveryCurrent(chargingStation)
        )
        response = OCPP16Constants.OCPP_RESERVATION_RESPONSE_ACCEPTED
        break
    }
    return response
  }

  private resolveTriggerMeterValueCandidates (
    chargingStation: ChargingStation,
    connectorId: number | undefined
  ): null | ResolvedTriggerMeterValueCandidate[] {
    const candidates =
      connectorId != null
        ? [{ connectorId, connectorStatus: chargingStation.getConnectorStatus(connectorId) }]
        : [...chargingStation.iterateConnectors(true)]
    if (isEmpty(candidates)) {
      return null
    }
    const plannedTransactions = new Map<ConnectorStatus, Set<number | undefined>>()
    const resolvedCandidates: ResolvedTriggerMeterValueCandidate[] = []
    try {
      for (const target of candidates) {
        if (target.connectorStatus == null || target.connectorStatus.transactionEnding === true) {
          return null
        }
        const transactionId =
          target.connectorStatus.transactionStarted === true &&
          target.connectorStatus.transactionId != null
            ? convertToInt(target.connectorStatus.transactionId)
            : undefined
        const plannedForConnector = plannedTransactions.get(target.connectorStatus) ?? new Set()
        if (
          this.pendingTriggeredMeterValues.get(target.connectorStatus)?.has(transactionId) ===
            true ||
          plannedForConnector.has(transactionId)
        ) {
          return null
        }
        plannedForConnector.add(transactionId)
        plannedTransactions.set(target.connectorStatus, plannedForConnector)
        resolvedCandidates.push({
          connectorId: target.connectorId,
          connectorStatus: target.connectorStatus,
          transactionId,
        })
      }
    } catch {
      return null
    }
    return resolvedCandidates
  }

  private restartUpdatedMeterValuesForRunningTransactions (
    chargingStation: ChargingStation,
    value: string
  ): void {
    for (const { connectorId, connectorStatus } of chargingStation.iterateConnectors(true)) {
      if (connectorStatus.transactionStarted === true) {
        OCPP16ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId)
        OCPP16ServiceUtils.startUpdatedMeterValues(
          chargingStation,
          connectorId,
          secondsToMilliseconds(convertToInt(value))
        )
      }
    }
  }

  /**
   * Assigns the connector on which a RemoteStartTransaction request starts to the
   * request payload, falling back to the first available connector when none is specified.
   * @param chargingStation - Target charging station
   * @param commandPayload - RemoteStartTransaction request payload, mutated with the selected connector
   */
  private selectRemoteStartTransactionConnector (
    chargingStation: ChargingStation,
    commandPayload: RemoteStartTransactionRequest
  ): void {
    if (commandPayload.connectorId != null) {
      return
    }
    for (const { connectorId, connectorStatus } of chargingStation.iterateConnectors(true)) {
      const isReservedForOther =
        connectorStatus.status === OCPP16ChargePointStatus.Reserved &&
        !OCPP16ServiceUtils.hasReservation(chargingStation, connectorId, commandPayload.idTag)
      if (
        chargingStation.isConnectorAvailable(connectorId) &&
        connectorStatus.transactionStarted === false &&
        !isReservedForOther
      ) {
        commandPayload.connectorId = connectorId
        return
      }
    }
  }

  private async sendDiagnosticsStatusNotification (
    chargingStation: ChargingStation,
    status: OCPP16DiagnosticsStatus
  ): Promise<void> {
    await chargingStation.ocppRequestService.requestHandler<
      OCPP16DiagnosticsStatusNotificationRequest,
      OCPP16DiagnosticsStatusNotificationResponse
    >(chargingStation, OCPP16RequestCommand.DIAGNOSTICS_STATUS_NOTIFICATION, { status })
  }

  private async sendFirmwareStatusNotification (
    chargingStation: ChargingStation,
    status: OCPP16FirmwareStatus
  ): Promise<void> {
    await chargingStation.ocppRequestService.requestHandler<
      OCPP16FirmwareStatusNotificationRequest,
      OCPP16FirmwareStatusNotificationResponse
    >(chargingStation, OCPP16RequestCommand.FIRMWARE_STATUS_NOTIFICATION, {
      status,
    })
    if (chargingStation.stationInfo != null) {
      chargingStation.stationInfo.firmwareStatus = status
    }
  }

  private settleTriggeredMeterValueTargets (targets: readonly TriggeredMeterValueTarget[]): void {
    for (const target of targets) {
      target.delivery?.settle(true)
    }
  }

  private syncHeartbeatIntervalAlias (
    chargingStation: ChargingStation,
    standardKey: OCPP16StandardParametersKey | undefined,
    value: string,
    valueChanged: boolean
  ): boolean {
    if (!valueChanged) {
      return false
    }
    if (standardKey === OCPP16StandardParametersKey.HeartBeatInterval) {
      setConfigurationKeyValue(
        chargingStation,
        OCPP16StandardParametersKey.HeartbeatInterval,
        value
      )
      return true
    }
    if (standardKey === OCPP16StandardParametersKey.HeartbeatInterval) {
      setConfigurationKeyValue(
        chargingStation,
        OCPP16StandardParametersKey.HeartBeatInterval,
        value
      )
      return true
    }
    return false
  }

  private trackDiagnosticsUploadProgress (
    chargingStation: ChargingStation,
    ftpClient: Client
  ): void {
    ftpClient.trackProgress(info => {
      if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) return
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: ${(
          info.bytes / 1024
        ).toString()} bytes transferred from diagnostics archive ${info.name}`
      )
      if (chargingStation.stationInfo != null) {
        chargingStation.stationInfo.diagnosticsStatus = OCPP16DiagnosticsStatus.Uploading
      }
      chargingStation.ocppRequestService
        .requestHandler<
          OCPP16DiagnosticsStatusNotificationRequest,
          OCPP16DiagnosticsStatusNotificationResponse
        >(chargingStation, OCPP16RequestCommand.DIAGNOSTICS_STATUS_NOTIFICATION, {
          status: OCPP16DiagnosticsStatus.Uploading,
        })
        .catch((error: unknown) => {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Error while sending '${
              OCPP16RequestCommand.DIAGNOSTICS_STATUS_NOTIFICATION
            }'`,
            error
          )
        })
    })
  }

  private async updateFirmwareSimulation (
    chargingStation: ChargingStation,
    maxDelay = 30,
    minDelay = 15
  ): Promise<void> {
    if (!checkChargingStationState(chargingStation, chargingStation.logPrefix())) {
      return
    }
    if (!isValidRandomIntBounds(minDelay, maxDelay)) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.updateFirmwareSimulation: invalid bounds minDelay=${minDelay.toString()}, maxDelay=${maxDelay.toString()} — aborting firmware update simulation`
      )
      return
    }
    const stationState = this.getOrCreateStationState(chargingStation)
    if (stationState.firmwareUpdateInProgress === true) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.updateFirmwareSimulation: skipped, a firmware update lifecycle is already in flight`
      )
      return
    }
    stationState.firmwareUpdateInProgress = true
    try {
      for (const { connectorId, connectorStatus } of chargingStation.iterateConnectors(true)) {
        if (connectorStatus.transactionStarted === false) {
          await /* NOSONAR -- sequential by design */ sendAndSetConnectorStatus(chargingStation, {
            connectorId,
            status: OCPP16ChargePointStatus.Unavailable,
          })
        }
      }
      await this.sendFirmwareStatusNotification(chargingStation, OCPP16FirmwareStatus.Downloading)
      if (
        chargingStation.stationInfo?.firmwareUpgrade?.failureStatus ===
        OCPP16FirmwareStatus.DownloadFailed
      ) {
        await sleep(secondsToMilliseconds(randomInt(minDelay, maxDelay + 1)))
        await chargingStation.ocppRequestService.requestHandler<
          OCPP16FirmwareStatusNotificationRequest,
          OCPP16FirmwareStatusNotificationResponse
        >(chargingStation, OCPP16RequestCommand.FIRMWARE_STATUS_NOTIFICATION, {
          status: chargingStation.stationInfo.firmwareUpgrade.failureStatus,
        })
        chargingStation.stationInfo.firmwareStatus =
          chargingStation.stationInfo.firmwareUpgrade.failureStatus
        return
      }
      await sleep(secondsToMilliseconds(randomInt(minDelay, maxDelay + 1)))
      await this.sendFirmwareStatusNotification(chargingStation, OCPP16FirmwareStatus.Downloaded)
      await this.waitForTransactionsAndPause(chargingStation, minDelay, maxDelay)
      if (!checkChargingStationState(chargingStation, chargingStation.logPrefix())) {
        return
      }
      await this.sendFirmwareStatusNotification(chargingStation, OCPP16FirmwareStatus.Installing)
      if (
        chargingStation.stationInfo?.firmwareUpgrade?.failureStatus ===
        OCPP16FirmwareStatus.InstallationFailed
      ) {
        await sleep(secondsToMilliseconds(randomInt(minDelay, maxDelay + 1)))
        await chargingStation.ocppRequestService.requestHandler<
          OCPP16FirmwareStatusNotificationRequest,
          OCPP16FirmwareStatusNotificationResponse
        >(chargingStation, OCPP16RequestCommand.FIRMWARE_STATUS_NOTIFICATION, {
          status: chargingStation.stationInfo.firmwareUpgrade.failureStatus,
        })
        chargingStation.stationInfo.firmwareStatus =
          chargingStation.stationInfo.firmwareUpgrade.failureStatus
        return
      }
      await sleep(secondsToMilliseconds(randomInt(minDelay, maxDelay + 1)))
      await this.sendFirmwareStatusNotification(chargingStation, OCPP16FirmwareStatus.Installed)
      if (chargingStation.stationInfo?.firmwareUpgrade?.reset === true) {
        await sleep(secondsToMilliseconds(randomInt(minDelay, maxDelay + 1)))
        await chargingStation.reset(OCPP16StopTransactionReason.REBOOT)
      }
    } finally {
      stationState.firmwareUpdateInProgress = undefined
    }
  }

  private async uploadDiagnosticsArchiveViaFtp (
    chargingStation: ChargingStation,
    uri: URL,
    ftpClient: Client
  ): Promise<{ fileName: string; type: 'uploaded' } | { type: 'noLog' } | { type: 'stale' }> {
    const logConfiguration = Configuration.getConfigurationSection<LogConfiguration>(
      ConfigurationSection.log
    )
    const logFile = logConfiguration.file
    if (logFile == null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Cannot get diagnostics: log file not configured`
      )
      return { type: 'noLog' }
    }
    // Log files are written by winston relative to the working directory, so the
    // scan must be too (a module-relative scan read the source tree in dev).
    const logFiles = readdirSync(resolve(process.cwd(), dirname(logFile)))
      .filter(file => file.endsWith(extname(logFile)))
      .map(file => join(dirname(logFile), file))
    // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
    const diagnosticsArchive = `${chargingStation.stationInfo?.chargingStationId}_logs.tar.gz`
    await create({ file: diagnosticsArchive, gzip: true }, logFiles)
    const accessResponse = await ftpClient.access({
      host: uri.hostname,
      ...(isNotEmptyString(uri.port) && { port: convertToInt(uri.port) }),
      ...(isNotEmptyString(uri.username) && { user: uri.username }),
      ...(isNotEmptyString(uri.password) && { password: uri.password }),
    })
    if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
      ftpClient.close()
      return { type: 'stale' }
    }
    let uploadResponse: FTPResponse | undefined
    if (accessResponse.code === 220) {
      this.trackDiagnosticsUploadProgress(chargingStation, ftpClient)
      uploadResponse = await ftpClient.uploadFrom(
        join(process.cwd(), diagnosticsArchive),
        `${uri.pathname}${diagnosticsArchive}`
      )
      if (!this.isIncomingRequestDeliveryCurrent(chargingStation)) {
        ftpClient.close()
        return { type: 'stale' }
      }
      if (uploadResponse.code === 226) {
        await this.sendDiagnosticsStatusNotification(
          chargingStation,
          OCPP16DiagnosticsStatus.Uploaded
        )
        if (chargingStation.stationInfo != null) {
          chargingStation.stationInfo.diagnosticsStatus = OCPP16DiagnosticsStatus.Uploaded
        }
        ftpClient.close()
        return { fileName: diagnosticsArchive, type: 'uploaded' }
      }
      throw new OCPPError(
        ErrorType.GENERIC_ERROR,
        `Diagnostics transfer failed with error code ${accessResponse.code.toString()}|${uploadResponse.code.toString()}`,
        OCPP16IncomingRequestCommand.GET_DIAGNOSTICS
      )
    }
    throw new OCPPError(
      ErrorType.GENERIC_ERROR,
      `Diagnostics transfer failed with error code ${accessResponse.code.toString()}|${uploadResponse?.code.toString() ?? 'unknown'}`,
      OCPP16IncomingRequestCommand.GET_DIAGNOSTICS
    )
  }

  private async uploadDiagnosticsArchiveViaFtpLifecycle (
    chargingStation: ChargingStation,
    uri: URL
  ): Promise<GetDiagnosticsResponse> {
    const ftpClient = new Client()
    const stationState = this.getOrCreateStationState(chargingStation)
    if (stationState.diagnosticsUploadInProgress === true) {
      // Supersede the in-flight lifecycle: abort it so its
      // `basic-ftp` client is closed and its awaited `uploadFrom`
      // promise rejects with `User closed client during task`, which
      // the outer catch converts into a terminal
      // `DiagnosticsStatusNotification(UploadFailed)` per OCPP 1.6
      // §4.4 / §7.24. The `finally` clause of the superseded handler
      // is identity-guarded and therefore will not clobber the state
      // fields this new lifecycle is about to claim.
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.handleRequestGetDiagnostics: Canceled previous diagnostics upload`
      )
      stationState.activeDiagnosticsAbortController?.abort()
    }
    const abortController = new AbortController()
    // `basic-ftp` v6 does not natively consume `AbortSignal`; the
    // documented interruption path is `Client.close()`, which invokes
    // `FtpContext.close()` and rejects the pending task with
    // `User closed client during task`.
    // See `basic-ftp` `Client.js` / `FtpContext.js`.
    const abortListener = (): void => {
      ftpClient.close()
    }
    abortController.signal.addEventListener('abort', abortListener, { once: true })
    stationState.activeDiagnosticsAbortController = abortController
    stationState.diagnosticsUploadInProgress = true
    try {
      const result = await this.uploadDiagnosticsArchiveViaFtp(chargingStation, uri, ftpClient)
      if (result.type === 'stale' || result.type === 'noLog') {
        return OCPP16Constants.OCPP_RESPONSE_EMPTY
      }
      return { fileName: result.fileName }
    } catch (error) {
      return await this.handleDiagnosticsFtpUploadFailure(chargingStation, ftpClient, error)
    } finally {
      abortController.signal.removeEventListener('abort', abortListener)
      if (stationState.activeDiagnosticsAbortController === abortController) {
        stationState.activeDiagnosticsAbortController = undefined
        stationState.diagnosticsUploadInProgress = undefined
      }
    }
  }

  private async waitForTransactionsAndPause (
    chargingStation: ChargingStation,
    minDelay: number,
    maxDelay: number
  ): Promise<void> {
    let wasTransactionsStarted = false
    let transactionsStarted: boolean
    do {
      const runningTransactions = chargingStation.getNumberOfRunningTransactions()
      if (runningTransactions > 0) {
        const waitTime = secondsToMilliseconds(15)
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.waitForTransactionsAndPause: ${runningTransactions.toString()} transaction(s) in progress, waiting ${formatDurationMilliSeconds(
            waitTime
          )} before continuing firmware update simulation`
        )
        await sleep(waitTime) // NOSONAR -- sequential by design
        transactionsStarted = true
        wasTransactionsStarted = true
      } else {
        for (const { connectorId, connectorStatus } of chargingStation.iterateConnectors(true)) {
          if (connectorStatus.status !== OCPP16ChargePointStatus.Unavailable) {
            await /* NOSONAR -- sequential by design */ sendAndSetConnectorStatus(chargingStation, {
              connectorId,
              status: OCPP16ChargePointStatus.Unavailable,
            })
          }
        }
        transactionsStarted = false
      }
    } while (transactionsStarted)
    !wasTransactionsStarted &&
      (await sleep(secondsToMilliseconds(randomInt(minDelay, maxDelay + 1))))
  }
}
