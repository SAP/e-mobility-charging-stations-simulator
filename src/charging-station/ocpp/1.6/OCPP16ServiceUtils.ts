import {
  addSeconds,
  areIntervalsOverlapping,
  differenceInSeconds,
  type Interval,
  isAfter,
  isBefore,
  isWithinInterval,
} from 'date-fns'

import {
  type ChargingStation,
  getConfigurationKey,
  hasFeatureProfile,
  hasReservationExpired,
} from '../../../charging-station/index.js'
import {
  captureTransactionIntervalState,
  completeTransactionIntervalState,
  isCoherentModeActive,
  recordTransactionIntervalEmission,
  resolveInletToOutputEfficiency,
  restoreTransactionIntervalState,
  type TransactionIntervalState,
  type TransactionMeterValueDelivery,
  TransactionMeterValueDeliveryBarrier,
} from '../../../charging-station/meter-values/index.js'
import { BaseError, OCPPError } from '../../../exception/index.js'
import { OCPP_SCHEMA_SUBDIR } from '../../../resolveAssetsDir.js'
import {
  type ConfigurationKey,
  type ConnectorStatus,
  ErrorType,
  type GenericResponse,
  type MeterValue,
  type MeterValuesRequest,
  type MeterValuesResponse,
  OCPP16AuthorizationStatus,
  type OCPP16AvailabilityType,
  type OCPP16ChangeAvailabilityResponse,
  OCPP16ChargePointStatus,
  type OCPP16ChargingProfile,
  type OCPP16ChargingSchedule,
  type OCPP16ClearChargingProfileRequest,
  type OCPP16IdTagInfo,
  OCPP16IncomingRequestCommand,
  type OCPP16MeterValue,
  OCPP16MeterValueContext,
  OCPP16MeterValueFormat,
  OCPP16MeterValueMeasurand,
  OCPP16MeterValueUnit,
  OCPP16RequestCommand,
  type OCPP16SampledValue,
  type OCPP16SignedMeterValue,
  OCPP16StandardParametersKey,
  type OCPP16StatusNotificationRequest,
  type OCPP16StatusNotificationRequestParams,
  OCPP16StopTransactionReason,
  type OCPP16SupportedFeatureProfiles,
  OCPP16VendorParametersKey,
  OCPPVersion,
  PublicKeyWithSignedMeterValueEnumType,
  RequestCommand,
  type RequestParams,
  type StartTransactionRequest,
  type StartTransactionResponse,
  type StopTransactionReason,
  type StopTransactionRequest,
  type StopTransactionResponse,
} from '../../../types/index.js'
import {
  clampToSafeTimerValue,
  clone,
  Constants,
  convertToBoolean,
  convertToDate,
  convertToInt,
  ensureError,
  getEnumStringValue,
  isNotEmptyArray,
  isNotEmptyString,
  logger,
  roundTo,
  truncateId,
} from '../../../utils/index.js'
import { mapOCPP16Status, OCPPAuthServiceFactory } from '../auth/index.js'
import { sendAndSetConnectorStatus } from '../OCPPConnectorStatusOperations.js'
import {
  assertMeterValueBuilderResult,
  buildEmptyMeterValue,
  buildMeterValue,
  createPayloadConfigs,
  getSampledValueTemplate,
  PayloadValidatorOptions,
  projectSnapshotDcOutputValue,
} from '../OCPPServiceUtils.js'
import { generateSignedMeterData } from '../OCPPSignedMeterDataGenerator.js'
import {
  claimPublicKeyDelivery,
  parsePublicKeyWithSignedMeterValue,
  type PublicKeyDeliveryToken,
  releasePublicKeyDelivery,
  retainPublicKeyDelivery,
  shouldIncludePublicKey,
  type SignedSampledValueResult,
  type SigningConfig,
  transferPublicKeyDelivery,
  validateSigningPrerequisites,
} from '../OCPPSignedMeterValueUtils.js'
import { OCPP16Constants } from './OCPP16Constants.js'
import { buildOCPP16SampledValue, buildSignedOCPP16SampledValue } from './OCPP16RequestBuilders.js'

const moduleName = 'OCPP16ServiceUtils'

const requireOCPP16MeterValue = (meterValue: MeterValue): OCPP16MeterValue => {
  assertMeterValueBuilderResult(meterValue, OCPPVersion.VERSION_16)
  return meterValue
}

const RFC3339_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|([+-])(\d{2}):(\d{2}))$/
const DAYS_PER_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const
const OCPP16_CHARGE_POINT_STATUSES: ReadonlySet<string> = new Set<string>(
  Object.values(OCPP16ChargePointStatus)
)

/**
 * Rejects statuses that OCPP 1.6 cannot encode: OCPP 2.0.1 `Occupied` has no
 * 1.6 counterpart (OCPP 2.0.1 Part 2 §3.23).
 * @param status - Untrusted connector status.
 * @returns `true` when the value is an OCPP 1.6 charge point status.
 */
const isOCPP16ChargePointStatus = (status: string): status is OCPP16ChargePointStatus =>
  OCPP16_CHARGE_POINT_STATUSES.has(status)

const isLeapYear = (year: number): boolean =>
  year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)

const hasOcppTimestampYear = (timestamp: Date): boolean => {
  const year = timestamp.getUTCFullYear()
  return year >= 0 && year <= 9999 && /^\d{4}-/.test(timestamp.toISOString())
}

const isLeapSecondBoundary = (instant: number): boolean => {
  const precedingSecond = new Date(instant)
  return (
    precedingSecond.getUTCHours() === 23 &&
    precedingSecond.getUTCMinutes() === 59 &&
    precedingSecond.getUTCSeconds() === 59 &&
    ((precedingSecond.getUTCMonth() === 5 && precedingSecond.getUTCDate() === 30) ||
      (precedingSecond.getUTCMonth() === 11 && precedingSecond.getUTCDate() === 31))
  )
}

const parseStopTransactionTimestamp = (timestamp: string): Date | undefined => {
  const match = RFC3339_TIMESTAMP_PATTERN.exec(timestamp)
  if (match == null) return undefined

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const fraction = match.at(7)
  const offsetHourMatch = match.at(10)
  const offsetMinuteMatch = match.at(11)
  const offsetHour = offsetHourMatch == null ? 0 : Number(offsetHourMatch)
  const offsetMinute = offsetMinuteMatch == null ? 0 : Number(offsetMinuteMatch)

  if (
    month < 1 ||
    month > 12 ||
    hour > 23 ||
    minute > 59 ||
    second > 60 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return undefined
  }
  const daysInMonth = month === 2 && isLeapYear(year) ? 29 : DAYS_PER_MONTH[month - 1]
  if (day < 1 || day > daysInMonth) return undefined

  const millisecond = fraction == null ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0'))
  const localTimestamp = new Date(0)
  localTimestamp.setUTCFullYear(year, month - 1, day)
  localTimestamp.setUTCHours(hour, minute, Math.min(second, 59), millisecond)
  const offsetSign = match[9] === '+' ? 1 : -1
  const signedOffsetMinutes =
    match[8].toUpperCase() === 'Z' ? 0 : offsetSign * (offsetHour * 60 + offsetMinute)
  const precedingInstant = localTimestamp.getTime() - signedOffsetMinutes * 60_000
  if (!Number.isFinite(precedingInstant)) return undefined

  if (second === 60 && !isLeapSecondBoundary(precedingInstant)) return undefined

  const normalizedTimestamp = new Date(precedingInstant + (second === 60 ? 1000 : 0))
  return hasOcppTimestampYear(normalizedTimestamp) ? normalizedTimestamp : undefined
}

type ClearTransactionEndingHandler = (restorePeriodicMeterValues?: boolean) => void

interface RequestDeliveryState {
  buffered: boolean
  callError: boolean
  responseReceived: boolean
  sent: boolean
  transportErrorAmbiguous: boolean
}

interface StopTransactionDeliveryContext {
  bufferStopTransactionWithoutSending: boolean
  chargingStation: ChargingStation
  connectorId: number
  connectorStatus: ConnectorStatus
  deferredPredecessorRejection: boolean
  lifecycleAbortSignal: AbortSignal
  publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
  rawTransactionId: number | string
  requestOverrides: Partial<StopTransactionRequest>
  requestParams: RequestParams | undefined
  stopDeliveryState: RequestDeliveryState
  stopRequestStarted: boolean
  stopTransactionFallbackSnapshot: Readonly<StopTransactionRequest> | undefined
  stopTransactionHasPublicKey: boolean
  stopTransactionIntervalRestored: boolean
  stopTransactionIntervalState: TransactionIntervalState | undefined
  stopTransactionRequestSettled: boolean
  stopTransactionSnapshot: Readonly<StopTransactionRequest> | undefined
  strictEndMeterValueIsSolePublicKeyCarrier: boolean
  terminalMeterValuesDeliveryStarted: boolean
  terminalMeterValuesHasPublicKey: boolean
  terminalMeterValuesRequest: MeterValuesRequest | undefined
  terminalRejectionTransferred: boolean
  validatedStopReason: OCPP16StopTransactionReason | undefined
}

interface StopTransactionEndMeterValueContext {
  chargingStation: ChargingStation
  connectorId: number
  hasTransactionDataOverride: boolean
  meterStop: number
  signingForcesTransactionData: boolean
  strictEndMeterValueEnabled: boolean
  timestamp: Date
  transactionDataEnabled: boolean
}

interface StopTransactionPublicKeyState {
  oncePerTransactionPublicKey: boolean
  stopTransactionHasPublicKey: boolean
  strictEndMeterValueIsSolePublicKeyCarrier: boolean
  terminalMeterValuesHasPublicKey: boolean
  transactionData: OCPP16MeterValue[] | undefined
  transactionDataWithPublicKey: OCPP16MeterValue[] | undefined
}

interface StopTransactionPublicKeyStateContext {
  chargingStation: ChargingStation
  hasTransactionDataOverride: boolean
  strictEndMeterValueEnabled: boolean
  transactionData: OCPP16MeterValue[] | undefined
  transactionEndMeterValue: OCPP16MeterValue | undefined
}

interface StopTransactionTransactionDataContext {
  chargingStation: ChargingStation
  connectorId: number
  connectorStatus: ConnectorStatus
  hasTransactionDataOverride: boolean
  meterStop: number
  rawTransactionId: number | string
  signingForcesTransactionData: boolean
  transactionData: OCPP16MeterValue[] | undefined
  transactionDataEnabled: boolean
  transactionEndMeterValue: OCPP16MeterValue | undefined
}

interface StopTransactionTransactionDataResult {
  intervalState?: TransactionIntervalState
  transactionData: OCPP16MeterValue[] | undefined
}

interface TerminalMeterValuesDelivery {
  deliveryState: RequestDeliveryState
  lifecycleAbortPromise: Promise<'aborted'>
  replayState: TerminalMeterValuesReplayState
}

interface TerminalMeterValuesReplayState {
  error: OCPPError | undefined
  promise: Promise<undefined>
}

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class OCPP16ServiceUtils {
  private static readonly incomingRequestSchemaNames: readonly [
    OCPP16IncomingRequestCommand,
    string
  ][] = [
    [OCPP16IncomingRequestCommand.CANCEL_RESERVATION, 'CancelReservation'],
    [OCPP16IncomingRequestCommand.CHANGE_AVAILABILITY, 'ChangeAvailability'],
    [OCPP16IncomingRequestCommand.CHANGE_CONFIGURATION, 'ChangeConfiguration'],
    [OCPP16IncomingRequestCommand.CLEAR_CACHE, 'ClearCache'],
    [OCPP16IncomingRequestCommand.CLEAR_CHARGING_PROFILE, 'ClearChargingProfile'],
    [OCPP16IncomingRequestCommand.DATA_TRANSFER, 'DataTransfer'],
    [OCPP16IncomingRequestCommand.GET_COMPOSITE_SCHEDULE, 'GetCompositeSchedule'],
    [OCPP16IncomingRequestCommand.GET_CONFIGURATION, 'GetConfiguration'],
    [OCPP16IncomingRequestCommand.GET_DIAGNOSTICS, 'GetDiagnostics'],
    [OCPP16IncomingRequestCommand.GET_LOCAL_LIST_VERSION, 'GetLocalListVersion'],
    [OCPP16IncomingRequestCommand.REMOTE_START_TRANSACTION, 'RemoteStartTransaction'],
    [OCPP16IncomingRequestCommand.REMOTE_STOP_TRANSACTION, 'RemoteStopTransaction'],
    [OCPP16IncomingRequestCommand.RESERVE_NOW, 'ReserveNow'],
    [OCPP16IncomingRequestCommand.RESET, 'Reset'],
    [OCPP16IncomingRequestCommand.SEND_LOCAL_LIST, 'SendLocalList'],
    [OCPP16IncomingRequestCommand.SET_CHARGING_PROFILE, 'SetChargingProfile'],
    [OCPP16IncomingRequestCommand.TRIGGER_MESSAGE, 'TriggerMessage'],
    [OCPP16IncomingRequestCommand.UNLOCK_CONNECTOR, 'UnlockConnector'],
    [OCPP16IncomingRequestCommand.UPDATE_FIRMWARE, 'UpdateFirmware'],
  ]

  private static readonly outgoingRequestSchemaNames: readonly [OCPP16RequestCommand, string][] = [
    [OCPP16RequestCommand.AUTHORIZE, 'Authorize'],
    [OCPP16RequestCommand.BOOT_NOTIFICATION, 'BootNotification'],
    [OCPP16RequestCommand.DATA_TRANSFER, 'DataTransfer'],
    [OCPP16RequestCommand.DIAGNOSTICS_STATUS_NOTIFICATION, 'DiagnosticsStatusNotification'],
    [OCPP16RequestCommand.FIRMWARE_STATUS_NOTIFICATION, 'FirmwareStatusNotification'],
    [OCPP16RequestCommand.HEARTBEAT, 'Heartbeat'],
    [OCPP16RequestCommand.METER_VALUES, 'MeterValues'],
    [OCPP16RequestCommand.START_TRANSACTION, 'StartTransaction'],
    [OCPP16RequestCommand.STATUS_NOTIFICATION, 'StatusNotification'],
    [OCPP16RequestCommand.STOP_TRANSACTION, 'StopTransaction'],
  ]

  private static readonly periodicMeterValuesIntervals = new WeakMap<ConnectorStatus, number>()

  private static readonly startTransactionOperations = new WeakMap<
    ConnectorStatus,
    Promise<StartTransactionResponse>
  >()

  private static readonly stopTransactionOperations = new WeakMap<
    ConnectorStatus,
    { promise: Promise<StopTransactionResponse>; transactionId: number | string }
  >()

  /**
   * Post-hoc signing wrapper for OCPP 1.6 Signed Meter Values whitepaper
   * §3.3.6 (`SampledDataSignUpdatedReadings`). When
   * `SampledDataSignReadings` and `SampledDataSignUpdatedReadings` are
   * both enabled and a signing key is configured for the connector,
   * appends a paired `SignedData` `SampledValue` to the supplied
   * `MeterValue`. Idempotent no-op when signing is disabled or the
   * signing prerequisites are absent.
   *
   * Mutates `meterValue.sampledValue` in place. By default, records an included
   * public key for the active transaction; callers building a delivery may
   * defer that state transition until the request owns delivery.
   * @param chargingStation - Target charging station.
   * @param connectorId - Connector identifier owning the transaction.
   * @param transactionId - Active transaction identifier.
   * @param meterValue - MeterValue to mutate (in place).
   * @param context - Reading context for the emitted `SignedData` sampled value (defaults to `Sample.Periodic`); pass `Trigger` for TriggerMessage-originated emissions per OCPP 1.6 Core Table 30.
   * @param commitState - Whether inclusion immediately commits the transaction public-key flag.
   * @returns Whether the appended signed value carries the transaction public key.
   */
  public static appendSignedUpdatedReadings (
    chargingStation: ChargingStation,
    connectorId: number,
    transactionId: number,
    meterValue: OCPP16MeterValue,
    context: OCPP16MeterValueContext = OCPP16MeterValueContext.SAMPLE_PERIODIC,
    commitState = true
  ): boolean {
    if (
      !OCPP16ServiceUtils.isSigningEnabled(chargingStation) ||
      !OCPP16ServiceUtils.isSigningUpdatedReadingsEnabled(chargingStation)
    ) {
      return false
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus?.transactionStarted !== true) {
      return false
    }
    const signingCfg = OCPP16ServiceUtils.readSigningConfigForConnector(
      chargingStation,
      connectorId
    )
    if (signingCfg == null) {
      return false
    }
    const energyWh = chargingStation.getEnergyActiveImportRegisterByTransactionId(transactionId)
    const publicKeySentInTransaction = connectorStatus.publicKeySentInTransaction ?? false
    const signedResult = OCPP16ServiceUtils.buildSignedSampledValue(
      signingCfg,
      energyWh,
      context,
      transactionId,
      publicKeySentInTransaction,
      meterValue.timestamp
    )
    meterValue.sampledValue.push(signedResult.sampledValue)
    if (signedResult.publicKeyIncluded && commitState) {
      connectorStatus.publicKeySentInTransaction = true
    }
    return signedResult.publicKeyIncluded
  }

  /**
   * @param commandParams - Status notification parameters; `connectorStatus`
   * takes precedence over `status`
   * @returns Formatted OCPP 1.6 StatusNotification request payload
   * @throws {OCPPError} When no connector status is supplied, or when it is not
   * a valid OCPP 1.6 charge point status
   */
  public static buildStatusNotificationRequest (
    commandParams: OCPP16StatusNotificationRequestParams
  ): OCPP16StatusNotificationRequest {
    const { connectorId, errorCode } = commandParams
    const status = commandParams.connectorStatus ?? commandParams.status
    if (status == null || !isOCPP16ChargePointStatus(status)) {
      throw new OCPPError(
        ErrorType.INTERNAL_ERROR,
        `Cannot build status notification payload: invalid connector status for connector ${connectorId.toString()}`,
        RequestCommand.STATUS_NOTIFICATION
      )
    }
    return {
      connectorId,
      // OCPP 2.0.1 has no errorCode; the 1.6 request service supplies NO_ERROR
      // before calling this builder.
      errorCode,
      status,
    } satisfies OCPP16StatusNotificationRequest
  }

  /**
   * Builds a meter value for the beginning of a transaction.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier
   * @param meterStart - Initial meter reading in Wh
   * @returns Meter value with the transaction begin context
   */
  public static buildTransactionBeginMeterValue (
    chargingStation: ChargingStation,
    connectorId: number,
    meterStart: number | undefined
  ): OCPP16MeterValue {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    const transactionId = connectorStatus?.transactionId
    const coherentSession =
      transactionId != null ? chargingStation.getCoherentSession(transactionId) : undefined
    if (transactionId != null && isCoherentModeActive(coherentSession)) {
      return OCPP16ServiceUtils.buildCoherentTransactionBeginMeterValue(
        chargingStation,
        transactionId
      )
    }
    const meterValue = requireOCPP16MeterValue(buildEmptyMeterValue())
    const meterStartOutputWh = meterStart ?? 0
    // Energy.Active.Import.Register measurand (default)
    const sampledValueTemplate = getSampledValueTemplate(chargingStation, connectorId)
    if (sampledValueTemplate != null) {
      const projectedMeterStartWh = projectSnapshotDcOutputValue(
        chargingStation,
        connectorId,
        undefined,
        sampledValueTemplate.location,
        OCPP16MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
        meterStartOutputWh,
        false
      )
      const unitDivider =
        sampledValueTemplate.unit === OCPP16MeterValueUnit.KILO_WATT_HOUR
          ? Constants.UNIT_DIVIDER_KILO
          : 1
      meterValue.sampledValue.push(
        buildOCPP16SampledValue(
          sampledValueTemplate,
          roundTo(projectedMeterStartWh / unitDivider, 4),
          OCPP16MeterValueContext.TRANSACTION_BEGIN
        )
      )
    }
    if (
      OCPP16ServiceUtils.isSigningEnabled(chargingStation) &&
      OCPP16ServiceUtils.isSigningStartedReadingsEnabled(chargingStation)
    ) {
      const connectorStatus = chargingStation.getConnectorStatus(connectorId)
      const transactionId = connectorStatus?.transactionId ?? 0
      const publicKeySentInTransaction = connectorStatus?.publicKeySentInTransaction ?? false
      const signingCfg = OCPP16ServiceUtils.readSigningConfigForConnector(
        chargingStation,
        connectorId
      )
      if (signingCfg != null) {
        const signedResult = OCPP16ServiceUtils.buildSignedSampledValue(
          signingCfg,
          meterStartOutputWh,
          OCPP16MeterValueContext.TRANSACTION_BEGIN,
          transactionId,
          publicKeySentInTransaction,
          meterValue.timestamp
        )
        meterValue.sampledValue.push(signedResult.sampledValue)
        if (signedResult.publicKeyIncluded && connectorStatus != null) {
          connectorStatus.publicKeySentInTransaction = true
        }
      }
    }
    return meterValue
  }

  /**
   * Builds an array of transaction data meter values from begin and end values.
   * @param transactionBeginMeterValue - Meter value at transaction start
   * @param transactionEndMeterValue - Meter value at transaction end
   * @returns Array containing the begin and end meter values
   */
  public static buildTransactionDataMeterValues (
    transactionBeginMeterValue: OCPP16MeterValue,
    transactionEndMeterValue: OCPP16MeterValue
  ): OCPP16MeterValue[] {
    const meterValues: OCPP16MeterValue[] = []
    meterValues.push(transactionBeginMeterValue, transactionEndMeterValue)
    return meterValues
  }

  /**
   * @param chargingStation - Target charging station
   * @param connectorId - Connector ID associated with the transaction
   * @param meterStop - Final meter reading in Wh at transaction end
   * @param timestamp - Timestamp shared with the StopTransaction snapshot
   * @returns MeterValue containing the transaction end energy reading
   */
  public static buildTransactionEndMeterValue (
    chargingStation: ChargingStation,
    connectorId: number,
    meterStop: number | undefined,
    timestamp = new Date()
  ): OCPP16MeterValue {
    const sampledValueTemplate = getSampledValueTemplate(chargingStation, connectorId)
    if (sampledValueTemplate == null) {
      throw new BaseError(
        `Missing MeterValues for default measurand '${OCPP16MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER}' in template on connector id ${connectorId.toString()}`
      )
    }
    const meterStopOutputWh = meterStop ?? 0
    const projectedMeterStopWh = projectSnapshotDcOutputValue(
      chargingStation,
      connectorId,
      undefined,
      sampledValueTemplate.location,
      OCPP16MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
      meterStopOutputWh,
      false
    )
    const unitDivider =
      sampledValueTemplate.unit === OCPP16MeterValueUnit.KILO_WATT_HOUR
        ? Constants.UNIT_DIVIDER_KILO
        : 1
    const meterValue = requireOCPP16MeterValue(buildEmptyMeterValue(timestamp))
    meterValue.sampledValue.push(
      buildOCPP16SampledValue(
        sampledValueTemplate,
        roundTo(projectedMeterStopWh / unitDivider, 4),
        OCPP16MeterValueContext.TRANSACTION_END
      )
    )
    if (OCPP16ServiceUtils.isSigningEnabled(chargingStation)) {
      const connectorStatus = chargingStation.getConnectorStatus(connectorId)
      const transactionId = connectorStatus?.transactionId ?? 0
      const publicKeySentInTransaction = connectorStatus?.publicKeySentInTransaction ?? false
      const signingCfg = OCPP16ServiceUtils.readSigningConfigForConnector(
        chargingStation,
        connectorId
      )
      if (signingCfg != null) {
        const signedResult = OCPP16ServiceUtils.buildSignedSampledValue(
          signingCfg,
          meterStopOutputWh,
          OCPP16MeterValueContext.TRANSACTION_END,
          transactionId,
          publicKeySentInTransaction,
          meterValue.timestamp
        )
        meterValue.sampledValue.push(signedResult.sampledValue)
      }
    }
    return meterValue
  }

  /**
   * Changes the availability of connectors and updates their status.
   * @param chargingStation - Target charging station
   * @param connectorIds - Array of connector identifiers to update
   * @param chargePointStatus - New charge point status to set
   * @param availabilityType - Operative or inoperative availability type
   * @param isOperationCurrent - Optional operation-ownership guard for post-await mutation
   * @returns Accepted or scheduled availability change response
   */
  public static readonly changeAvailability = async (
    chargingStation: ChargingStation,
    connectorIds: number[],
    chargePointStatus: OCPP16ChargePointStatus,
    availabilityType: OCPP16AvailabilityType,
    isOperationCurrent?: () => boolean
  ): Promise<OCPP16ChangeAvailabilityResponse> => {
    const responses: OCPP16ChangeAvailabilityResponse[] = []
    for (const connectorId of connectorIds) {
      let response: OCPP16ChangeAvailabilityResponse =
        OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_ACCEPTED
      const connectorStatus = chargingStation.getConnectorStatus(connectorId)
      if (connectorStatus == null) {
        continue
      }
      if (connectorStatus.transactionStarted === true) {
        response = OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_SCHEDULED
      }
      connectorStatus.availability = availabilityType
      if (response === OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_ACCEPTED) {
        await sendAndSetConnectorStatus(
          chargingStation,
          { connectorId, status: chargePointStatus },
          { isOperationCurrent, send: true, waitForResponse: false }
        )
        if (isOperationCurrent?.() === false) {
          return OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_REJECTED
        }
      }
      responses.push(response)
    }
    if (responses.includes(OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_SCHEDULED)) {
      return OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_SCHEDULED
    }
    return OCPP16Constants.OCPP_AVAILABILITY_RESPONSE_ACCEPTED
  }

  /**
   * Checks whether a feature profile is enabled on the charging station.
   * @param chargingStation - Target charging station
   * @param featureProfile - Feature profile to check
   * @param command - OCPP command requiring the feature profile
   * @returns Whether the feature profile is enabled
   */
  public static checkFeatureProfile (
    chargingStation: ChargingStation,
    featureProfile: OCPP16SupportedFeatureProfiles,
    command: OCPP16IncomingRequestCommand | OCPP16RequestCommand
  ): boolean {
    if (!hasFeatureProfile(chargingStation, featureProfile)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.checkFeatureProfile: Trying to '${command}' without '${featureProfile}' feature enabled in ${
          OCPP16StandardParametersKey.SupportedFeatureProfiles
        } in configuration`
      )
      return false
    }
    return true
  }

  /**
   * Clears charging profiles matching the given criteria from the profiles array.
   * @param chargingStation - Target charging station
   * @param commandPayload - Clear charging profile request with filter criteria
   * @param chargingProfiles - Array of charging profiles to filter
   * @returns Whether any charging profiles were cleared
   */
  public static readonly clearChargingProfiles = (
    chargingStation: ChargingStation,
    commandPayload: OCPP16ClearChargingProfileRequest,
    chargingProfiles: OCPP16ChargingProfile[] | undefined
  ): boolean => {
    const { chargingProfilePurpose, id, stackLevel } = commandPayload
    let profileCleared = false
    if (isNotEmptyArray(chargingProfiles)) {
      // Errata 3.25: ALL specified fields must match (AND logic).
      // null/undefined fields are wildcards (match any).
      const unmatchedProfiles = chargingProfiles.filter(
        (chargingProfile: OCPP16ChargingProfile) => {
          const matchesId = id == null || chargingProfile.chargingProfileId === id
          const matchesPurpose =
            chargingProfilePurpose == null ||
            chargingProfile.chargingProfilePurpose === chargingProfilePurpose
          const matchesStackLevel = stackLevel == null || chargingProfile.stackLevel === stackLevel
          if (matchesId && matchesPurpose && matchesStackLevel) {
            logger.debug(
              `${chargingStation.logPrefix()} ${moduleName}.clearChargingProfiles: Matching charging profile(s) cleared: %j`,
              chargingProfile
            )
            profileCleared = true
            return false
          }
          return true
        }
      )
      chargingProfiles.length = 0
      chargingProfiles.push(...unmatchedProfiles)
    }
    return profileCleared
  }

  /**
   * Composes a composite charging schedule from higher and lower priority schedules.
   * @param chargingScheduleHigher - Higher priority charging schedule
   * @param chargingScheduleLower - Lower priority charging schedule
   * @param compositeInterval - Time interval for the composite schedule
   * @returns Composed charging schedule or undefined if both inputs are null
   */
  public static readonly composeChargingSchedules = (
    chargingScheduleHigher: OCPP16ChargingSchedule | undefined,
    chargingScheduleLower: OCPP16ChargingSchedule | undefined,
    compositeInterval: Interval
  ): OCPP16ChargingSchedule | undefined => {
    if (chargingScheduleHigher == null && chargingScheduleLower == null) {
      return undefined
    }
    if (chargingScheduleHigher != null && chargingScheduleLower == null) {
      return OCPP16ServiceUtils.composeChargingSchedule(chargingScheduleHigher, compositeInterval)
    }
    if (chargingScheduleHigher == null && chargingScheduleLower != null) {
      return OCPP16ServiceUtils.composeChargingSchedule(chargingScheduleLower, compositeInterval)
    }
    if (chargingScheduleHigher == null || chargingScheduleLower == null) {
      return undefined
    }
    const compositeChargingScheduleHigher = OCPP16ServiceUtils.composeChargingSchedule(
      chargingScheduleHigher,
      compositeInterval
    )
    const compositeChargingScheduleLower = OCPP16ServiceUtils.composeChargingSchedule(
      chargingScheduleLower,
      compositeInterval
    )
    if (compositeChargingScheduleHigher == null || compositeChargingScheduleLower == null) {
      return compositeChargingScheduleHigher ?? compositeChargingScheduleLower
    }
    const compositeChargingScheduleHigherInterval: Interval = {
      end: addSeconds(
        compositeChargingScheduleHigher.startSchedule ?? new Date(),
        compositeChargingScheduleHigher.duration ?? 0
      ),
      start: compositeChargingScheduleHigher.startSchedule ?? new Date(),
    }
    const compositeChargingScheduleLowerInterval: Interval = {
      end: addSeconds(
        compositeChargingScheduleLower.startSchedule ?? new Date(),
        compositeChargingScheduleLower.duration ?? 0
      ),
      start: compositeChargingScheduleLower.startSchedule ?? new Date(),
    }
    const higherFirst = isBefore(
      compositeChargingScheduleHigherInterval.start,
      compositeChargingScheduleLowerInterval.start
    )
    if (
      !areIntervalsOverlapping(
        compositeChargingScheduleHigherInterval,
        compositeChargingScheduleLowerInterval
      )
    ) {
      return {
        ...compositeChargingScheduleLower,
        ...compositeChargingScheduleHigher,
        chargingSchedulePeriod: [
          ...compositeChargingScheduleHigher.chargingSchedulePeriod.map(schedulePeriod => {
            return {
              ...schedulePeriod,
              startPeriod: higherFirst
                ? 0
                : schedulePeriod.startPeriod +
                  differenceInSeconds(
                    compositeChargingScheduleHigherInterval.start,
                    compositeChargingScheduleLowerInterval.start
                  ),
            }
          }),
          ...compositeChargingScheduleLower.chargingSchedulePeriod.map(schedulePeriod => {
            return {
              ...schedulePeriod,
              startPeriod: higherFirst
                ? schedulePeriod.startPeriod +
                  differenceInSeconds(
                    compositeChargingScheduleLowerInterval.start,
                    compositeChargingScheduleHigherInterval.start
                  )
                : 0,
            }
          }),
        ].sort((a, b) => a.startPeriod - b.startPeriod),
        duration: higherFirst
          ? differenceInSeconds(
            compositeChargingScheduleLowerInterval.end,
            compositeChargingScheduleHigherInterval.start
          )
          : differenceInSeconds(
            compositeChargingScheduleHigherInterval.end,
            compositeChargingScheduleLowerInterval.start
          ),
        startSchedule: higherFirst
          ? (compositeChargingScheduleHigherInterval.start as Date)
          : (compositeChargingScheduleLowerInterval.start as Date),
      }
    }
    return {
      ...compositeChargingScheduleLower,
      ...compositeChargingScheduleHigher,
      chargingSchedulePeriod: [
        ...compositeChargingScheduleHigher.chargingSchedulePeriod.map(schedulePeriod => {
          return {
            ...schedulePeriod,
            startPeriod: higherFirst
              ? 0
              : schedulePeriod.startPeriod +
                differenceInSeconds(
                  compositeChargingScheduleHigherInterval.start,
                  compositeChargingScheduleLowerInterval.start
                ),
          }
        }),
        ...compositeChargingScheduleLower.chargingSchedulePeriod
          .filter((schedulePeriod, index) => {
            if (
              higherFirst &&
              isWithinInterval(
                addSeconds(
                  compositeChargingScheduleLowerInterval.start,
                  schedulePeriod.startPeriod
                ),
                {
                  end: compositeChargingScheduleHigherInterval.end,
                  start: compositeChargingScheduleLowerInterval.start,
                }
              )
            ) {
              return false
            }
            if (
              higherFirst &&
              index < compositeChargingScheduleLower.chargingSchedulePeriod.length - 1 &&
              !isWithinInterval(
                addSeconds(
                  compositeChargingScheduleLowerInterval.start,
                  schedulePeriod.startPeriod
                ),
                {
                  end: compositeChargingScheduleHigherInterval.end,
                  start: compositeChargingScheduleLowerInterval.start,
                }
              ) &&
              isWithinInterval(
                addSeconds(
                  compositeChargingScheduleLowerInterval.start,
                  compositeChargingScheduleLower.chargingSchedulePeriod[index + 1].startPeriod
                ),
                {
                  end: compositeChargingScheduleHigherInterval.end,
                  start: compositeChargingScheduleLowerInterval.start,
                }
              )
            ) {
              return false
            }
            if (
              !higherFirst &&
              isWithinInterval(
                addSeconds(
                  compositeChargingScheduleLowerInterval.start,
                  schedulePeriod.startPeriod
                ),
                {
                  end: compositeChargingScheduleLowerInterval.end,
                  start: compositeChargingScheduleHigherInterval.start,
                }
              )
            ) {
              return false
            }
            return true
          })
          .map((schedulePeriod, index) => {
            if (index === 0 && schedulePeriod.startPeriod !== 0) {
              schedulePeriod.startPeriod = 0
            }
            return {
              ...schedulePeriod,
              startPeriod: higherFirst
                ? schedulePeriod.startPeriod +
                  differenceInSeconds(
                    compositeChargingScheduleLowerInterval.start,
                    compositeChargingScheduleHigherInterval.start
                  )
                : 0,
            }
          }),
      ].sort((a, b) => a.startPeriod - b.startPeriod),
      duration: higherFirst
        ? differenceInSeconds(
          compositeChargingScheduleLowerInterval.end,
          compositeChargingScheduleHigherInterval.start
        )
        : differenceInSeconds(
          compositeChargingScheduleHigherInterval.end,
          compositeChargingScheduleLowerInterval.start
        ),
      startSchedule: higherFirst
        ? (compositeChargingScheduleHigherInterval.start as Date)
        : (compositeChargingScheduleLowerInterval.start as Date),
    }
  }

  /**
   * OCPP 1.6 Incoming Request Service validator configurations
   * @returns Array of validator configuration tuples
   */
  public static readonly createIncomingRequestPayloadConfigs = (): [
    OCPP16IncomingRequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP16ServiceUtils.incomingRequestSchemaNames, '.json')

  /**
   * OCPP 1.6 Incoming Request Response Service validator configurations
   * @returns Array of validator configuration tuples
   */
  public static readonly createIncomingRequestResponsePayloadConfigs = (): [
    OCPP16IncomingRequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP16ServiceUtils.incomingRequestSchemaNames, 'Response.json')

  /**
   * Factory options for OCPP 1.6 payload validators
   * @param moduleName - Name of the OCPP module
   * @param methodName - Name of the method/command
   * @returns Factory options object for OCPP 1.6 validators
   */
  public static readonly createPayloadOptions = (moduleName: string, methodName: string) =>
    PayloadValidatorOptions(
      OCPPVersion.VERSION_16,
      `${OCPP_SCHEMA_SUBDIR}/1.6`,
      moduleName,
      methodName
    )

  /**
   * OCPP 1.6 Request Service validator configurations
   * @returns Array of validator configuration tuples
   */
  public static readonly createRequestPayloadConfigs = (): [
    OCPP16RequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP16ServiceUtils.outgoingRequestSchemaNames, '.json')

  /**
   * OCPP 1.6 Response Service validator configurations
   * @returns Array of validator configuration tuples
   */
  public static readonly createResponsePayloadConfigs = (): [
    OCPP16RequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP16ServiceUtils.outgoingRequestSchemaNames, 'Response.json')

  /**
   * Gets the OCPP 1.6 StartTransaction currently in flight on a connector.
   * Shutdown awaits it before deciding whether the accepted transaction needs a StopTransaction.
   * @param connectorStatus - Connector whose pending start is queried
   * @returns The pending start operation, or undefined when no start is in flight
   */
  public static getPendingStartTransaction (
    connectorStatus: ConnectorStatus
  ): Promise<StartTransactionResponse> | undefined {
    return OCPP16ServiceUtils.startTransactionOperations.get(connectorStatus)
  }

  /**
   * Checks whether a connector or the charging station has a valid reservation for the given idTag.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier to check
   * @param idTag - RFID tag to match against the reservation
   * @returns Whether a valid reservation exists for the idTag
   */
  public static readonly hasReservation = (
    chargingStation: ChargingStation,
    connectorId: number,
    idTag: string
  ): boolean => {
    const connectorReservation = chargingStation.getReservationBy('connectorId', connectorId)
    const chargingStationReservation = chargingStation.getReservationBy('connectorId', 0)
    if (
      (chargingStation.getConnectorStatus(connectorId)?.status ===
        OCPP16ChargePointStatus.Reserved &&
        connectorReservation != null &&
        !hasReservationExpired(connectorReservation) &&
        connectorReservation.idTag === idTag) ||
      (chargingStation.getConnectorStatus(0)?.status === OCPP16ChargePointStatus.Reserved &&
        chargingStationReservation != null &&
        !hasReservationExpired(chargingStationReservation) &&
        chargingStationReservation.idTag === idTag)
    ) {
      logger.debug(
        `${chargingStation.logPrefix()} ${moduleName}.hasReservation: Connector id ${connectorId.toString()} has a valid reservation for idTag '${truncateId(idTag)}': %j`,
        connectorReservation ?? chargingStationReservation
      )
      return true
    }
    return false
  }

  /**
   * Determines whether a configuration key should be visible in GetConfiguration responses.
   * @param key - Configuration key to check
   * @returns Whether the key is visible
   */
  public static isConfigurationKeyVisible (key: ConfigurationKey): boolean {
    if (key.visible == null) {
      return true
    }
    return key.visible
  }

  /**
   * @param chargingStation - Target charging station
   * @returns Whether signed meter value generation is enabled (SampledDataSignReadings=true)
   */
  public static isSigningEnabled (chargingStation: ChargingStation): boolean {
    return convertToBoolean(
      getConfigurationKey(chargingStation, OCPP16VendorParametersKey.SampledDataSignReadings)?.value
    )
  }

  /**
   * @param chargingStation - Target charging station
   * @returns Whether signing of meter values at transaction start is enabled
   *   (SampledDataSignStartedReadings=true)
   */
  public static isSigningStartedReadingsEnabled (chargingStation: ChargingStation): boolean {
    return convertToBoolean(
      getConfigurationKey(chargingStation, OCPP16VendorParametersKey.SampledDataSignStartedReadings)
        ?.value
    )
  }

  /**
   * @param chargingStation - Target charging station
   * @returns Whether signing of meter values during transaction updates is enabled
   *   (SampledDataSignUpdatedReadings=true)
   */
  public static isSigningUpdatedReadingsEnabled (chargingStation: ChargingStation): boolean {
    return convertToBoolean(
      getConfigurationKey(chargingStation, OCPP16VendorParametersKey.SampledDataSignUpdatedReadings)
        ?.value
    )
  }

  /**
   * Stops a transaction remotely on the given connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier with the active transaction
   * @returns Accepted or rejected generic response
   */
  public static readonly remoteStopTransaction = async (
    chargingStation: ChargingStation,
    connectorId: number
  ): Promise<GenericResponse> => {
    const stopResponse = await OCPP16ServiceUtils.stopTransactionOnConnector(
      chargingStation,
      connectorId,
      OCPP16StopTransactionReason.REMOTE
    )
    if (stopResponse.idTagInfo?.status === OCPP16AuthorizationStatus.ACCEPTED) {
      return OCPP16Constants.OCPP_RESPONSE_ACCEPTED
    }
    return OCPP16Constants.OCPP_RESPONSE_REJECTED
  }

  /**
   * Sets or replaces a charging profile on a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier to set the profile on
   * @param cp - Charging profile to set
   */
  public static setChargingProfile (
    chargingStation: ChargingStation,
    connectorId: number,
    cp: OCPP16ChargingProfile
  ): void {
    if (chargingStation.getConnectorStatus(connectorId)?.chargingProfiles == null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.setChargingProfile: Trying to set a charging profile on connector id ${connectorId.toString()} with an uninitialized charging profiles array attribute, applying deferred initialization`
      )
      const connectorStatus = chargingStation.getConnectorStatus(connectorId)
      if (connectorStatus != null) {
        connectorStatus.chargingProfiles = []
      }
    }
    if (!Array.isArray(chargingStation.getConnectorStatus(connectorId)?.chargingProfiles)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.setChargingProfile: Trying to set a charging profile on connector id ${connectorId.toString()} with an improper attribute type for the charging profiles array, applying proper type deferred initialization`
      )
      const connectorStatus = chargingStation.getConnectorStatus(connectorId)
      if (connectorStatus != null) {
        connectorStatus.chargingProfiles = []
      }
    }
    cp.chargingSchedule.startSchedule = convertToDate(cp.chargingSchedule.startSchedule)
    cp.validFrom = convertToDate(cp.validFrom)
    cp.validTo = convertToDate(cp.validTo)
    const cpReplaced = OCPP16ServiceUtils.replaceMatchingChargingProfile(
      chargingStation,
      connectorId,
      cp
    )
    !cpReplaced && chargingStation.getConnectorStatus(connectorId)?.chargingProfiles?.push(cp)
  }

  /**
   * Sends a StartTransaction request to the Central System for the given connector.
   * A graceful station stop waits for this request to settle before deciding whether
   * the newly accepted transaction needs an immediate StopTransaction.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier to start the transaction on
   * @param idTag - Optional RFID tag for the transaction
   * @param requestParams - Optional request transport behavior
   * @param requestOverrides - Optional protocol fields supplied by an external caller
   * @returns Start transaction response from the Central System
   */
  public static async startTransactionOnConnector (
    chargingStation: ChargingStation,
    connectorId: number,
    idTag?: string,
    requestParams?: RequestParams,
    requestOverrides: Omit<Partial<StartTransactionRequest>, 'connectorId' | 'idTag'> = {}
  ): Promise<StartTransactionResponse> {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus != null) connectorStatus.transactionStarting = true
    const operation = chargingStation.ocppRequestService.requestHandler<
      Partial<StartTransactionRequest>,
      StartTransactionResponse
    >(
      chargingStation,
      RequestCommand.START_TRANSACTION,
      {
        ...requestOverrides,
        connectorId,
        ...(idTag != null && { idTag }),
      },
      { ...requestParams, waitForResponseOnStationStop: true }
    )
    if (connectorStatus != null) {
      OCPP16ServiceUtils.startTransactionOperations.set(connectorStatus, operation)
    }
    try {
      return await operation
    } finally {
      if (
        connectorStatus != null &&
        OCPP16ServiceUtils.startTransactionOperations.get(connectorStatus) === operation
      ) {
        OCPP16ServiceUtils.startTransactionOperations.delete(connectorStatus)
        delete connectorStatus.transactionStarting
      }
    }
  }

  /**
   * Starts periodic meter value updates for an active transaction on a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier with the active transaction
   * @param interval - Meter value sample interval in milliseconds
   */
  public static startUpdatedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    interval: number
  ): void {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus == null) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: Connector ${connectorId.toString()} not found`
      )
      return
    }
    if (connectorStatus.transactionStarted !== true || connectorStatus.transactionId == null) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: No active transaction on connector ${connectorId.toString()}`
      )
      return
    }
    if (interval <= 0) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: MeterValueSampleInterval set to ${interval.toString()}, not sending MeterValues`
      )
      return
    }
    const rawTransactionId = connectorStatus.transactionId
    OCPP16ServiceUtils.periodicMeterValuesIntervals.set(connectorStatus, interval)
    let lastSampleAt = Date.now()
    let elapsedIntervalCarry = 0
    connectorStatus.transactionUpdatedMeterValuesSetInterval = setInterval(() => {
      let delivery: TransactionMeterValueDelivery | undefined
      ;(async () => {
        if (
          connectorStatus.transactionStarted !== true ||
          connectorStatus.transactionEnding === true ||
          connectorStatus.transactionId !== rawTransactionId ||
          OCPP16ServiceUtils.stopTransactionOperations.get(connectorStatus)?.transactionId ===
            rawTransactionId
        ) {
          return
        }
        elapsedIntervalCarry += interval
        delivery = TransactionMeterValueDeliveryBarrier.beginIfIdle(
          connectorStatus,
          rawTransactionId
        )
        if (delivery == null) return
        const deliveryTurn = delivery.waitForTurn()
        if (deliveryTurn != null) await deliveryTurn
        if (
          chargingStation.getConnectorStatus(connectorId)?.transactionStarted !== true ||
          Boolean(connectorStatus.transactionEnding) ||
          connectorStatus.transactionId !== rawTransactionId ||
          OCPP16ServiceUtils.stopTransactionOperations.get(connectorStatus)?.transactionId ===
            rawTransactionId
        ) {
          delivery.settle(true)
          return
        }
        const transactionId = convertToInt(rawTransactionId)
        const sampleAt = Date.now()
        const elapsedInterval = Math.max(elapsedIntervalCarry, sampleAt - lastSampleAt)
        const intervalState = captureTransactionIntervalState(connectorStatus)
        const meterValue = requireOCPP16MeterValue(
          buildMeterValue(chargingStation, { interval: elapsedInterval, transactionId })
        )
        lastSampleAt = sampleAt
        elapsedIntervalCarry = 0
        completeTransactionIntervalState(intervalState, 'default', [meterValue])
        const publicKeyIncluded = OCPP16ServiceUtils.appendSignedUpdatedReadings(
          chargingStation,
          connectorId,
          transactionId,
          meterValue
        )
        const request: MeterValuesRequest = {
          connectorId,
          meterValue: [meterValue],
          transactionId,
        }
        const publicKeyDeliveryToken = claimPublicKeyDelivery(
          connectorStatus,
          transactionId,
          request,
          publicKeyIncluded
        )
        let deliverySettled = false
        const markDeliverySettled = (definitivelyRejected = false): void => {
          if (deliverySettled) return
          deliverySettled = true
          delivery?.settle(definitivelyRejected)
        }

        const deliveryState = {
          buffered: false,
          callError: false,
          responseReceived: false,
          sent: false,
          transportErrorAmbiguous: false,
        }
        let rejectedDeliveryRestored = false
        const restoreRejectedDelivery = (): void => {
          if (rejectedDeliveryRestored) return
          rejectedDeliveryRestored = true
          restoreTransactionIntervalState(intervalState, connectorStatus, 'default')
          releasePublicKeyDelivery(publicKeyDeliveryToken)
        }
        const handleDeliveryFailure = (error: unknown): void => {
          const definitelyRejected =
            !deliveryState.transportErrorAmbiguous &&
            (deliveryState.callError || (!deliveryState.responseReceived && !deliveryState.sent))
          if (!deliveryState.buffered && definitelyRejected) {
            restoreRejectedDelivery()
          } else if (
            !deliveryState.buffered &&
            (deliveryState.sent ||
              deliveryState.responseReceived ||
              deliveryState.transportErrorAmbiguous)
          ) {
            retainPublicKeyDelivery(publicKeyDeliveryToken)
          }
          if (!deliveryState.buffered) markDeliverySettled(definitelyRejected)
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: Error while sending '${RequestCommand.METER_VALUES}':`,
            error
          )
        }
        chargingStation.ocppRequestService
          .requestHandler<MeterValuesRequest, MeterValuesResponse>(
            chargingStation,
            RequestCommand.METER_VALUES,
            request,
            {
              onError: (_error, isCallError) => {
                deliveryState.callError ||= isCallError
                if (isCallError || deliveryState.buffered) {
                  const definitivelyRejected = !deliveryState.transportErrorAmbiguous
                  if (definitivelyRejected) {
                    restoreRejectedDelivery()
                  } else {
                    retainPublicKeyDelivery(publicKeyDeliveryToken)
                  }
                  markDeliverySettled(definitivelyRejected)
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
              },
              throwError: true,
            }
          )
          .then(() => {
            retainPublicKeyDelivery(publicKeyDeliveryToken)
            markDeliverySettled()
            return undefined
          })
          .catch(handleDeliveryFailure)
      })().catch((error: unknown) => {
        delivery?.settle(true)
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: Error while preparing '${RequestCommand.METER_VALUES}':`,
          error
        )
      })
    }, clampToSafeTimerValue(interval))
  }

  /**
   * Sends a StopTransaction request to the Central System for the given connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier with the active transaction
   * @param reason - Optional stop transaction reason
   * @param requestOverrides - Optional StopTransaction payload overrides
   * @param requestParams - Optional transport behavior overrides
   * @returns Stop transaction response from the Central System
   */
  public static stopTransactionOnConnector (
    chargingStation: ChargingStation,
    connectorId: number,
    reason?: StopTransactionReason,
    requestOverrides: Partial<StopTransactionRequest> = {},
    requestParams?: RequestParams
  ): Promise<StopTransactionResponse> {
    let connectorStatus: ConnectorStatus | undefined
    try {
      connectorStatus = chargingStation.getConnectorStatus(connectorId)
    } catch (error) {
      return Promise.reject(ensureError(error))
    }
    const rawTransactionId = connectorStatus?.transactionId
    const lifecycleAbortSignal = chargingStation.lifecycleAbortSignal

    let normalizedTimestamp: Date | undefined
    if (Object.hasOwn(requestOverrides, 'timestamp')) {
      try {
        normalizedTimestamp = OCPP16ServiceUtils.normalizeStopTransactionTimestamp(
          requestOverrides.timestamp
        )
      } catch (error) {
        return Promise.reject(ensureError(error))
      }
    }

    const activeStopTransaction =
      connectorStatus != null
        ? OCPP16ServiceUtils.stopTransactionOperations.get(connectorStatus)
        : undefined
    if (activeStopTransaction != null) {
      if (
        activeStopTransaction.transactionId === rawTransactionId ||
        (connectorStatus?.transactionEnding === true && rawTransactionId == null)
      ) {
        return activeStopTransaction.promise
      }
      return Promise.reject(
        new OCPPError(
          ErrorType.GENERIC_ERROR,
          `${chargingStation.logPrefix()} ${moduleName}.stopTransactionOnConnector: Stop transaction ${activeStopTransaction.transactionId.toString()} is still in progress on connector ${connectorId.toString()}; cannot stop replacement transaction ${rawTransactionId?.toString() ?? 'unknown'}`,
          RequestCommand.STOP_TRANSACTION
        )
      )
    }
    if (connectorStatus?.transactionEnding === true) {
      return Promise.reject(
        new OCPPError(
          ErrorType.GENERIC_ERROR,
          `${chargingStation.logPrefix()} ${moduleName}.stopTransactionOnConnector: Transaction is pending terminal response processing on connector ${connectorId.toString()}`,
          RequestCommand.STOP_TRANSACTION
        )
      )
    }
    if (connectorStatus?.transactionStarted !== true || rawTransactionId == null) {
      return Promise.reject(
        new BaseError(
          `${chargingStation.logPrefix()} ${moduleName}.stopTransactionOnConnector: No active transaction on connector ${connectorId.toString()}`
        )
      )
    }

    const rawStopReason = reason ?? requestOverrides.reason
    const validatedStopReason = getEnumStringValue(OCPP16StopTransactionReason, rawStopReason)
    if (rawStopReason !== undefined && validatedStopReason == null) {
      return Promise.reject(
        new OCPPError(
          ErrorType.FORMAT_VIOLATION,
          `${moduleName}.stopTransactionOnConnector: Invalid StopTransaction reason '${rawStopReason}'`,
          RequestCommand.STOP_TRANSACTION
        )
      )
    }

    let transactionEndingOwned = true
    const periodicMeterValuesWasRunning =
      connectorStatus.transactionUpdatedMeterValuesSetInterval != null
    const periodicMeterValuesInterval =
      OCPP16ServiceUtils.periodicMeterValuesIntervals.get(connectorStatus)
    connectorStatus.transactionEnding = true
    OCPP16ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId)

    const context: StopTransactionDeliveryContext = {
      bufferStopTransactionWithoutSending: false,
      chargingStation,
      connectorId,
      connectorStatus,
      deferredPredecessorRejection: false,
      lifecycleAbortSignal,
      publicKeyDeliveryToken: undefined,
      rawTransactionId,
      requestOverrides,
      requestParams,
      stopDeliveryState: {
        buffered: false,
        callError: false,
        responseReceived: false,
        sent: false,
        transportErrorAmbiguous: false,
      },
      stopRequestStarted: false,
      stopTransactionFallbackSnapshot: undefined,
      stopTransactionHasPublicKey: false,
      stopTransactionIntervalRestored: false,
      stopTransactionIntervalState: undefined,
      stopTransactionRequestSettled: false,
      stopTransactionSnapshot: undefined,
      strictEndMeterValueIsSolePublicKeyCarrier: false,
      terminalMeterValuesDeliveryStarted: false,
      terminalMeterValuesHasPublicKey: false,
      terminalMeterValuesRequest: undefined,
      terminalRejectionTransferred: false,
      validatedStopReason,
    }
    const clearTransactionEnding = (restorePeriodicMeterValues = false): void => {
      if (!transactionEndingOwned) return
      if (connectorStatus.transactionId === rawTransactionId) {
        delete connectorStatus.transactionEnding
        if (
          restorePeriodicMeterValues &&
          periodicMeterValuesWasRunning &&
          periodicMeterValuesInterval != null &&
          connectorStatus.transactionStarted === true &&
          connectorStatus.transactionUpdatedMeterValuesSetInterval == null
        ) {
          OCPP16ServiceUtils.startUpdatedMeterValues(
            chargingStation,
            connectorId,
            periodicMeterValuesInterval
          )
        }
      }
      transactionEndingOwned = false
    }

    const stopTransactionPromise = (async (): Promise<StopTransactionResponse> => {
      try {
        const meterValueDependencies = await TransactionMeterValueDeliveryBarrier.wait(
          connectorStatus,
          rawTransactionId
        )
        context.bufferStopTransactionWithoutSending = isNotEmptyArray(meterValueDependencies)
        const timestamp = new Date(normalizedTimestamp ?? new Date())
        OCPP16ServiceUtils.materializeStopTransaction(context, timestamp)
        for (const dependency of meterValueDependencies) {
          dependency.onDefinitiveRejection(() => {
            if (!context.stopRequestStarted || context.stopDeliveryState.buffered) {
              OCPP16ServiceUtils.reconcileStopTransaction(context, timestamp)
            } else {
              context.deferredPredecessorRejection = true
            }
          })
        }

        if (connectorStatus.status !== OCPP16ChargePointStatus.Finishing) {
          await sendAndSetConnectorStatus(
            chargingStation,
            {
              connectorId,
              status: OCPP16ChargePointStatus.Finishing,
            },
            { expectedTransactionId: rawTransactionId, send: true }
          )
        }
        if (context.terminalMeterValuesRequest != null) {
          await OCPP16ServiceUtils.deliverTerminalMeterValues(context)
        }
        context.stopRequestStarted = true
        const stopTransactionResponse = await OCPP16ServiceUtils.dispatchStopTransactionRequest(
          context,
          timestamp,
          clearTransactionEnding
        )
        context.stopTransactionRequestSettled = true
        if (context.stopTransactionHasPublicKey) {
          retainPublicKeyDelivery(context.publicKeyDeliveryToken)
        }
        clearTransactionEnding()
        return stopTransactionResponse
      } catch (error) {
        OCPP16ServiceUtils.handleStopTransactionFailure(context, clearTransactionEnding)
        throw error
      }
    })()

    const operation = { promise: stopTransactionPromise, transactionId: rawTransactionId }
    OCPP16ServiceUtils.stopTransactionOperations.set(connectorStatus, operation)
    stopTransactionPromise
      .finally(() => {
        if (OCPP16ServiceUtils.stopTransactionOperations.get(connectorStatus) === operation) {
          OCPP16ServiceUtils.stopTransactionOperations.delete(connectorStatus)
        }
      })
      .catch(() => undefined)
    return stopTransactionPromise
  }

  /**
   * Stops periodic meter value updates for a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier to stop updates for
   */
  public static stopUpdatedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number
  ): void {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus?.transactionUpdatedMeterValuesSetInterval != null) {
      clearInterval(connectorStatus.transactionUpdatedMeterValuesSetInterval)
      delete connectorStatus.transactionUpdatedMeterValuesSetInterval
      OCPP16ServiceUtils.periodicMeterValuesIntervals.delete(connectorStatus)
    }
  }

  public static updateAuthorizationCache (
    chargingStation: ChargingStation,
    idTag: string,
    idTagInfo: OCPP16IdTagInfo
  ): void {
    try {
      const authService = OCPPAuthServiceFactory.getInstance(chargingStation)
      authService.updateCacheEntry(idTag, mapOCPP16Status(idTagInfo.status), idTagInfo.expiryDate)
    } catch (error) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.updateAuthorizationCache: Cache update failed for '${truncateId(idTag)}':`,
        error
      )
    }
  }

  private static bufferCachedRequestPayload (
    chargingStation: ChargingStation,
    commandName: RequestCommand,
    payload: unknown,
    error: OCPPError
  ): boolean {
    for (const cachedRequest of chargingStation.requests.values()) {
      const [, , cachedCommandName, cachedPayload, bufferRequest] = cachedRequest
      if (cachedCommandName === commandName && cachedPayload === payload) {
        return bufferRequest?.(error) === true
      }
    }
    return false
  }

  /**
   * Coherent-path builder for the OCPP 1.6 transaction-begin MeterValue.
   * Routes through `buildMeterValue` so the begin MeterValue is drawn
   * from the same physics chain as subsequent samples (SoC in the
   * profile's initial band, energy=0, V=nominal, P=I=0). Vendor
   * parameter `StartTxnSampledData` (per the OCPP 1.6 Signed Meter
   * Values whitepaper) overrides `MeterValuesSampledData` for this
   * MeterValue when configured; `resolveEnabledMeasurands` falls back to
   * `MeterValuesSampledData` when the vendor key is absent.
   * @param chargingStation - Target charging station.
   * @param transactionId - Active transaction identifier.
   * @returns OCPP 1.6 MeterValue produced by the coherent physics chain.
   */
  private static buildCoherentTransactionBeginMeterValue (
    chargingStation: ChargingStation,
    transactionId: number | string
  ): OCPP16MeterValue {
    const startTxnSampledDataKey = OCPP16VendorParametersKey.StartTxnSampledData
    const measurandsKey =
      getConfigurationKey(chargingStation, startTxnSampledDataKey)?.value != null
        ? startTxnSampledDataKey
        : undefined
    return requireOCPP16MeterValue(
      buildMeterValue(chargingStation, {
        context: OCPP16MeterValueContext.TRANSACTION_BEGIN,
        interval: 0,
        measurandsKey,
        transactionId,
      })
    )
  }

  private static buildSignedSampledValue (
    signingConfig: SigningConfig,
    meterValue: number,
    context: OCPP16MeterValueContext,
    transactionId: number | string,
    publicKeySentInTransaction: boolean,
    timestamp: Date
  ): SignedSampledValueResult<OCPP16SampledValue> {
    const includePublicKey = shouldIncludePublicKey(
      signingConfig.publicKeyWithSignedMeterValue,
      publicKeySentInTransaction
    )

    const signedData = generateSignedMeterData(
      {
        context,
        meterSerialNumber: signingConfig.meterSerialNumber,
        meterValue,
        timestamp,
        transactionId,
      },
      includePublicKey ? signingConfig.publicKeyHex : undefined,
      signingConfig.signingMethod
    )
    return {
      publicKeyIncluded: includePublicKey && signingConfig.publicKeyHex != null,
      sampledValue: buildSignedOCPP16SampledValue(context, signedData),
    }
  }

  /**
   * Builds the StopTransaction end meter value when required by the strict compliance, transaction
   * data or signing configuration.
   * @param context - End meter value build context
   * @returns The end meter value, or undefined when not required or when building the signed value failed
   */
  private static buildStopTransactionEndMeterValue (
    context: StopTransactionEndMeterValueContext
  ): OCPP16MeterValue | undefined {
    if (
      !context.strictEndMeterValueEnabled &&
      (context.hasTransactionDataOverride ||
        !(context.transactionDataEnabled || context.signingForcesTransactionData))
    ) {
      return
    }
    if (context.strictEndMeterValueEnabled || context.transactionDataEnabled) {
      return OCPP16ServiceUtils.buildTransactionEndMeterValue(
        context.chargingStation,
        context.connectorId,
        context.meterStop,
        context.timestamp
      )
    }
    try {
      return OCPP16ServiceUtils.buildTransactionEndMeterValue(
        context.chargingStation,
        context.connectorId,
        context.meterStop,
        context.timestamp
      )
    } catch (error) {
      logger.warn(
        `${context.chargingStation.logPrefix()} ${moduleName}.stopTransactionOnConnector: Failed to build signed transaction data meter values for StopTransaction:`,
        error
      )
    }
  }

  /**
   * Builds a StopTransaction transaction-data snapshot carrying restored interval energy without
   * advancing the cumulative register a second time.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier
   * @param transactionId - Active transaction identifier
   * @param meterStop - Final cumulative register in Wh
   * @param meterValue - Base Transaction.End meter value
   * @returns An enriched snapshot when interval energy was represented
   */
  private static buildStopTransactionIntervalMeterValue (
    chargingStation: ChargingStation,
    connectorId: number,
    transactionId: number | string,
    meterStop: number,
    meterValue: OCPP16MeterValue
  ): OCPP16MeterValue | undefined {
    const intervalEnergyWh =
      chargingStation.getConnectorStatus(connectorId)?.transactionEnergyActiveImportIntervalCarry
        ?.default ?? 0
    if (intervalEnergyWh <= 0) return
    const intervalMeterValue = requireOCPP16MeterValue(
      buildMeterValue(chargingStation, {
        context: OCPP16MeterValueContext.TRANSACTION_END,
        debug: false,
        identity: {
          advanceEnergy: false,
          connectorId,
          energyIntervalWhOverride: intervalEnergyWh,
          energyRegisterWhOverride: meterStop,
          projectDcForLocation: true,
          snapshot: true,
          timestamp: meterValue.timestamp,
        },
        interval: 0,
        measurandsKey: OCPP16StandardParametersKey.StopTxnSampledData,
        transactionId,
      })
    )
    const intervalSamples = intervalMeterValue.sampledValue.filter(
      sampledValue =>
        sampledValue.measurand === OCPP16MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
    )
    if (!isNotEmptyArray(intervalSamples)) return
    const enrichedMeterValue = clone(meterValue)
    enrichedMeterValue.sampledValue.push(...intervalSamples)
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus != null) {
      recordTransactionIntervalEmission(
        connectorStatus,
        enrichedMeterValue,
        'default',
        intervalEnergyWh,
        chargingStation.getNumberOfPhases(),
        resolveInletToOutputEfficiency(
          chargingStation.stationInfo?.currentOutType,
          chargingStation.stationInfo?.conversionEfficiency
        )
      )
    }
    return enrichedMeterValue
  }

  /**
   * Builds the StopTransaction transaction data and completes the transaction interval state when
   * an interval meter value was built.
   * @param context - Transaction data build context
   * @returns The transaction data and the completed interval state when applicable
   */
  private static buildStopTransactionTransactionData (
    context: StopTransactionTransactionDataContext
  ): StopTransactionTransactionDataResult {
    if (
      context.hasTransactionDataOverride ||
      context.transactionEndMeterValue == null ||
      !(context.transactionDataEnabled || context.signingForcesTransactionData)
    ) {
      return { transactionData: context.transactionData }
    }
    const intervalState = captureTransactionIntervalState(context.connectorStatus)
    const intervalMeterValue = OCPP16ServiceUtils.buildStopTransactionIntervalMeterValue(
      context.chargingStation,
      context.connectorId,
      context.rawTransactionId,
      context.meterStop,
      context.transactionEndMeterValue
    )
    const transactionDataEndMeterValue = intervalMeterValue ?? context.transactionEndMeterValue
    if (intervalMeterValue != null) {
      completeTransactionIntervalState(intervalState, 'default', [intervalMeterValue])
    }
    const transactionData = OCPP16ServiceUtils.buildTransactionDataMeterValues(
      context.connectorStatus.transactionBeginMeterValue as OCPP16MeterValue,
      transactionDataEndMeterValue
    )
    return intervalMeterValue != null ? { intervalState, transactionData } : { transactionData }
  }

  private static readonly composeChargingSchedule = (
    chargingSchedule: OCPP16ChargingSchedule,
    compositeInterval: Interval
  ): OCPP16ChargingSchedule | undefined => {
    if (chargingSchedule.startSchedule == null || chargingSchedule.duration == null) {
      return undefined
    }
    const chargingScheduleInterval: Interval = {
      end: addSeconds(chargingSchedule.startSchedule, chargingSchedule.duration),
      start: chargingSchedule.startSchedule,
    }
    if (areIntervalsOverlapping(chargingScheduleInterval, compositeInterval)) {
      chargingSchedule.chargingSchedulePeriod.sort((a, b) => a.startPeriod - b.startPeriod)
      if (isBefore(chargingScheduleInterval.start, compositeInterval.start)) {
        return {
          ...chargingSchedule,
          chargingSchedulePeriod: chargingSchedule.chargingSchedulePeriod
            .filter((schedulePeriod, index) => {
              if (
                isWithinInterval(
                  addSeconds(chargingScheduleInterval.start, schedulePeriod.startPeriod),
                  compositeInterval
                )
              ) {
                return true
              }
              if (
                index < chargingSchedule.chargingSchedulePeriod.length - 1 &&
                !isWithinInterval(
                  addSeconds(chargingScheduleInterval.start, schedulePeriod.startPeriod),
                  compositeInterval
                ) &&
                isWithinInterval(
                  addSeconds(
                    chargingScheduleInterval.start,
                    chargingSchedule.chargingSchedulePeriod[index + 1].startPeriod
                  ),
                  compositeInterval
                )
              ) {
                return true
              }
              return false
            })
            .map((schedulePeriod, index) => {
              if (index === 0 && schedulePeriod.startPeriod !== 0) {
                schedulePeriod.startPeriod = 0
              }
              return schedulePeriod
            }),
          duration: differenceInSeconds(chargingScheduleInterval.end, compositeInterval.start),
          startSchedule: compositeInterval.start as Date,
        }
      }
      if (isAfter(chargingScheduleInterval.end, compositeInterval.end)) {
        return {
          ...chargingSchedule,
          chargingSchedulePeriod: chargingSchedule.chargingSchedulePeriod.filter(schedulePeriod =>
            isWithinInterval(
              addSeconds(chargingScheduleInterval.start, schedulePeriod.startPeriod),
              compositeInterval
            )
          ),
          duration: differenceInSeconds(compositeInterval.end, chargingScheduleInterval.start),
        }
      }
      return chargingSchedule
    }
  }

  /**
   * Delivers the terminal MeterValues request with its lifecycle-abort and replay handling.
   * @param context - Stop transaction delivery context
   */
  private static async deliverTerminalMeterValues (
    context: StopTransactionDeliveryContext
  ): Promise<void> {
    context.terminalMeterValuesDeliveryStarted = true
    const lifecycleAbort = Promise.withResolvers<'aborted'>()
    const meterValuesReplay = Promise.withResolvers<undefined>()
    const terminalMeterValuesDelivery: TerminalMeterValuesDelivery = {
      deliveryState: {
        buffered: false,
        callError: false,
        responseReceived: false,
        sent: false,
        transportErrorAmbiguous: false,
      },
      lifecycleAbortPromise: lifecycleAbort.promise,
      replayState: {
        error: undefined,
        promise: meterValuesReplay.promise,
      },
    }
    let meterValuesReplaySettled = false
    const markMeterValuesSettled = (): void => {
      if (meterValuesReplaySettled) return
      meterValuesReplaySettled = true
      meterValuesReplay.resolve(undefined)
    }
    const onLifecycleAbort = (): void => {
      lifecycleAbort.resolve('aborted')
    }
    if (context.lifecycleAbortSignal.aborted) {
      onLifecycleAbort()
    } else {
      context.lifecycleAbortSignal.addEventListener('abort', onLifecycleAbort, { once: true })
    }
    try {
      const meterValuesRequest = Promise.resolve(
        context.chargingStation.ocppRequestService.requestHandler<
          MeterValuesRequest,
          MeterValuesResponse
        >(
          context.chargingStation,
          RequestCommand.METER_VALUES,
          context.terminalMeterValuesRequest,
          {
            bufferOnErrorDuringStationStop: true,
            materializeOnCancellationBeforeSend: true,
            onError: (error, isCallError) => {
              terminalMeterValuesDelivery.deliveryState.callError ||= isCallError
              if (isCallError) {
                if (terminalMeterValuesDelivery.deliveryState.transportErrorAmbiguous) {
                  retainPublicKeyDelivery(context.publicKeyDeliveryToken)
                } else {
                  OCPP16ServiceUtils.transferRejectedTerminalMeterValues(context)
                }
                markMeterValuesSettled()
              } else if (!meterValuesReplaySettled) {
                terminalMeterValuesDelivery.replayState.error = error
                markMeterValuesSettled()
              }
            },
            onMessageSent: () => {
              terminalMeterValuesDelivery.deliveryState.sent = true
              markMeterValuesSettled()
            },
            onRequestBuffered: () => {
              terminalMeterValuesDelivery.deliveryState.buffered = true
              retainPublicKeyDelivery(context.publicKeyDeliveryToken)
            },
            onResponseReceived: () => {
              terminalMeterValuesDelivery.deliveryState.responseReceived = true
              retainPublicKeyDelivery(context.publicKeyDeliveryToken)
              markMeterValuesSettled()
            },
            onTransportError: (_error, deliveryAmbiguous) => {
              terminalMeterValuesDelivery.deliveryState.transportErrorAmbiguous ||=
                deliveryAmbiguous
              if (deliveryAmbiguous) retainPublicKeyDelivery(context.publicKeyDeliveryToken)
            },
            skipBufferingOnError: false,
            throwError: context.strictEndMeterValueIsSolePublicKeyCarrier,
          }
        )
      )
      try {
        await OCPP16ServiceUtils.settleTerminalMeterValuesRequest(
          context,
          meterValuesRequest,
          terminalMeterValuesDelivery
        )
      } catch (error) {
        await OCPP16ServiceUtils.handleTerminalMeterValuesRejection(
          context,
          error,
          terminalMeterValuesDelivery
        )
      }
    } finally {
      context.lifecycleAbortSignal.removeEventListener('abort', onLifecycleAbort)
    }
  }

  /**
   * Sends the StopTransaction request with its delivery callbacks.
   * @param context - Stop transaction delivery context
   * @param timestamp - Normalized StopTransaction timestamp
   * @param clearTransactionEnding - Clears the transaction-ending ownership state
   * @returns The StopTransaction response
   */
  private static dispatchStopTransactionRequest (
    context: StopTransactionDeliveryContext,
    timestamp: Date,
    clearTransactionEnding: ClearTransactionEndingHandler
  ): Promise<StopTransactionResponse> {
    return context.chargingStation.ocppRequestService.requestHandler<
      StopTransactionRequest,
      StopTransactionResponse
    >(context.chargingStation, RequestCommand.STOP_TRANSACTION, context.stopTransactionSnapshot, {
      ...context.requestParams,
      bufferOnErrorDuringStationStop: true,
      materializeOnCancellationBeforeSend: true,
      ...(context.bufferStopTransactionWithoutSending && { bufferWithoutSending: true }),
      onError: (error, isCallError) => {
        context.stopDeliveryState.callError ||= isCallError
        if (isCallError) {
          OCPP16ServiceUtils.restoreStopTransactionInterval(context)
          if (context.stopTransactionHasPublicKey) {
            releasePublicKeyDelivery(context.publicKeyDeliveryToken)
          }
        }
        if (context.stopTransactionRequestSettled && isCallError) {
          clearTransactionEnding(true)
        }
        context.requestParams?.onError?.(error, isCallError)
      },
      onMessageSent: () => {
        context.stopDeliveryState.sent = true
        context.requestParams?.onMessageSent?.()
      },
      onRequestBuffered: () => {
        context.stopDeliveryState.buffered = true
        if (context.deferredPredecessorRejection) {
          OCPP16ServiceUtils.reconcileStopTransaction(context, timestamp)
        }
        if (context.stopTransactionHasPublicKey) {
          retainPublicKeyDelivery(context.publicKeyDeliveryToken)
        }
        context.requestParams?.onRequestBuffered?.()
      },
      onResponseReceived: () => {
        context.stopDeliveryState.responseReceived = true
        if (context.stopTransactionHasPublicKey) {
          retainPublicKeyDelivery(context.publicKeyDeliveryToken)
        }
        context.requestParams?.onResponseReceived?.()
      },
      onTransportError: (error, deliveryAmbiguous) => {
        context.stopDeliveryState.transportErrorAmbiguous ||= deliveryAmbiguous
        if (deliveryAmbiguous && context.stopTransactionHasPublicKey) {
          retainPublicKeyDelivery(context.publicKeyDeliveryToken)
        }
        context.requestParams?.onTransportError?.(error, deliveryAmbiguous)
      },
      rawPayload: true,
      skipBufferingOnError: false,
      throwError: true,
    })
  }

  /**
   * Handles a failed StopTransaction delivery by settling the public-key delivery, the
   * transaction interval state and the transaction-ending ownership.
   * @param context - Stop transaction delivery context
   * @param clearTransactionEnding - Clears the transaction-ending ownership state
   */
  private static handleStopTransactionFailure (
    context: StopTransactionDeliveryContext,
    clearTransactionEnding: ClearTransactionEndingHandler
  ): void {
    context.stopTransactionRequestSettled = true
    if (
      context.terminalMeterValuesRequest != null &&
      !context.terminalMeterValuesDeliveryStarted &&
      !context.stopTransactionHasPublicKey
    ) {
      releasePublicKeyDelivery(context.publicKeyDeliveryToken)
    }
    const terminalMeterValuesCached =
      context.terminalMeterValuesRequest != null &&
      OCPP16ServiceUtils.hasCachedRequestPayload(
        context.chargingStation,
        RequestCommand.METER_VALUES,
        context.terminalMeterValuesRequest
      )
    const stopTransactionCached =
      context.stopTransactionSnapshot != null &&
      OCPP16ServiceUtils.hasCachedRequestPayload(
        context.chargingStation,
        RequestCommand.STOP_TRANSACTION,
        context.stopTransactionSnapshot
      )
    const definitelyRejected =
      context.stopDeliveryState.callError ||
      (!context.stopDeliveryState.buffered &&
        !context.stopDeliveryState.responseReceived &&
        !context.stopDeliveryState.sent &&
        !context.stopDeliveryState.transportErrorAmbiguous)
    if (context.stopTransactionHasPublicKey) {
      if (stopTransactionCached || !definitelyRejected) {
        retainPublicKeyDelivery(context.publicKeyDeliveryToken)
      } else {
        releasePublicKeyDelivery(context.publicKeyDeliveryToken)
      }
    }
    if (!stopTransactionCached && definitelyRejected) {
      OCPP16ServiceUtils.restoreStopTransactionInterval(context)
    }
    if (
      context.connectorStatus.transactionId !== context.rawTransactionId ||
      (!terminalMeterValuesCached && !stopTransactionCached)
    ) {
      clearTransactionEnding(true)
    }
  }

  /**
   * Handles a rejected terminal MeterValues request by retaining its cached payload,
   * transferring its public key to the StopTransaction fallback, or releasing the rejected
   * public-key delivery.
   * @param context - Stop transaction delivery context
   * @param error - Terminal MeterValues rejection error
   * @param terminalMeterValuesDelivery - Terminal MeterValues delivery state
   */
  private static async handleTerminalMeterValuesRejection (
    context: StopTransactionDeliveryContext,
    error: unknown,
    terminalMeterValuesDelivery: TerminalMeterValuesDelivery
  ): Promise<void> {
    const terminalMeterValuesCached = OCPP16ServiceUtils.hasCachedRequestPayload(
      context.chargingStation,
      RequestCommand.METER_VALUES,
      context.terminalMeterValuesRequest
    )
    if (terminalMeterValuesCached) {
      terminalMeterValuesDelivery.deliveryState.buffered = true
      retainPublicKeyDelivery(context.publicKeyDeliveryToken)
      await Promise.race([
        terminalMeterValuesDelivery.replayState.promise,
        terminalMeterValuesDelivery.lifecycleAbortPromise,
      ])
      context.bufferStopTransactionWithoutSending =
        (context.lifecycleAbortSignal.aborted || context.chargingStation.isStopping()) &&
        OCPP16ServiceUtils.hasCachedRequestPayload(
          context.chargingStation,
          RequestCommand.METER_VALUES,
          context.terminalMeterValuesRequest
        )
      if (
        !context.bufferStopTransactionWithoutSending &&
        terminalMeterValuesDelivery.replayState.error != null
      ) {
        throw terminalMeterValuesDelivery.replayState.error
      }
    } else {
      const definitelyRejected =
        !terminalMeterValuesDelivery.deliveryState.transportErrorAmbiguous &&
        (terminalMeterValuesDelivery.deliveryState.callError ||
          (!terminalMeterValuesDelivery.deliveryState.responseReceived &&
            !terminalMeterValuesDelivery.deliveryState.sent))
      if (definitelyRejected && OCPP16ServiceUtils.transferRejectedTerminalMeterValues(context)) {
        // The StopTransaction fallback now owns the rejected terminal public key.
      } else if (definitelyRejected) {
        releasePublicKeyDelivery(context.publicKeyDeliveryToken)
        throw error
      } else {
        retainPublicKeyDelivery(context.publicKeyDeliveryToken)
      }
    }
  }

  private static hasCachedRequestPayload (
    chargingStation: ChargingStation,
    commandName: RequestCommand,
    payload: unknown
  ): boolean {
    for (const [, , cachedCommandName, cachedPayload] of chargingStation.requests.values()) {
      if (cachedCommandName === commandName && cachedPayload === payload) return true
    }
    return false
  }

  /**
   * Materializes the StopTransaction snapshot, the terminal MeterValues request and the
   * public-key delivery state for the stopping transaction.
   * @param context - Stop transaction delivery context
   * @param timestamp - Normalized StopTransaction timestamp
   */
  private static materializeStopTransaction (
    context: StopTransactionDeliveryContext,
    timestamp: Date
  ): void {
    context.stopTransactionIntervalState = undefined
    context.stopTransactionIntervalRestored = false
    const transactionId = convertToInt(context.rawTransactionId)
    const finalEnergy = context.chargingStation.getEnergyActiveImportRegisterByTransactionId(
      context.rawTransactionId
    )
    const meterStop = Math.round(finalEnergy)
    const idTag = context.requestOverrides.idTag ?? context.connectorStatus.transactionIdTag
    const transactionDataEnabled =
      context.chargingStation.stationInfo?.transactionDataMeterValues === true
    const signingForcesTransactionData = OCPP16ServiceUtils.isSigningEnabled(
      context.chargingStation
    )
    const strictEndMeterValueEnabled =
      context.chargingStation.stationInfo?.beginEndMeterValues === true &&
      context.chargingStation.stationInfo.ocppStrictCompliance === true &&
      context.chargingStation.stationInfo.outOfOrderEndMeterValues === false
    const hasTransactionDataOverride = Object.hasOwn(context.requestOverrides, 'transactionData')
    const snapshotOverrides = clone(context.requestOverrides)
    let transactionData = snapshotOverrides.transactionData
    const transactionEndMeterValue = OCPP16ServiceUtils.buildStopTransactionEndMeterValue({
      chargingStation: context.chargingStation,
      connectorId: context.connectorId,
      hasTransactionDataOverride,
      meterStop,
      signingForcesTransactionData,
      strictEndMeterValueEnabled,
      timestamp,
      transactionDataEnabled,
    })
    const stopTransactionTransactionData = OCPP16ServiceUtils.buildStopTransactionTransactionData({
      chargingStation: context.chargingStation,
      connectorId: context.connectorId,
      connectorStatus: context.connectorStatus,
      hasTransactionDataOverride,
      meterStop,
      rawTransactionId: context.rawTransactionId,
      signingForcesTransactionData,
      transactionData,
      transactionDataEnabled,
      transactionEndMeterValue,
    })
    transactionData = stopTransactionTransactionData.transactionData
    context.stopTransactionIntervalState = stopTransactionTransactionData.intervalState
    const publicKeyState = OCPP16ServiceUtils.resolveStopTransactionPublicKeyState({
      chargingStation: context.chargingStation,
      hasTransactionDataOverride,
      strictEndMeterValueEnabled,
      transactionData,
      transactionEndMeterValue,
    })
    const { oncePerTransactionPublicKey, transactionDataWithPublicKey } = publicKeyState
    transactionData = publicKeyState.transactionData
    context.terminalMeterValuesHasPublicKey = publicKeyState.terminalMeterValuesHasPublicKey
    context.stopTransactionHasPublicKey = publicKeyState.stopTransactionHasPublicKey
    context.strictEndMeterValueIsSolePublicKeyCarrier =
      publicKeyState.strictEndMeterValueIsSolePublicKeyCarrier

    context.stopTransactionSnapshot = Object.freeze({
      ...snapshotOverrides,
      idTag,
      meterStop,
      timestamp,
      transactionData,
      transactionId,
      ...(context.validatedStopReason != null && { reason: context.validatedStopReason }),
    })
    if (
      context.strictEndMeterValueIsSolePublicKeyCarrier &&
      Array.isArray(transactionDataWithPublicKey) &&
      transactionDataWithPublicKey.some(meterValue =>
        OCPP16ServiceUtils.meterValueHasPublicKey(meterValue)
      )
    ) {
      context.stopTransactionFallbackSnapshot = Object.freeze({
        ...context.stopTransactionSnapshot,
        transactionData: transactionDataWithPublicKey,
      })
    }
    if (!context.strictEndMeterValueIsSolePublicKeyCarrier) {
      context.publicKeyDeliveryToken = claimPublicKeyDelivery(
        context.connectorStatus,
        context.rawTransactionId,
        context.stopTransactionSnapshot,
        oncePerTransactionPublicKey && context.stopTransactionHasPublicKey
      )
    }
    if (strictEndMeterValueEnabled && transactionEndMeterValue != null) {
      context.terminalMeterValuesRequest = {
        connectorId: context.connectorId,
        meterValue: [transactionEndMeterValue],
        transactionId,
      }
      if (oncePerTransactionPublicKey && context.terminalMeterValuesHasPublicKey) {
        context.publicKeyDeliveryToken = claimPublicKeyDelivery(
          context.connectorStatus,
          context.rawTransactionId,
          context.terminalMeterValuesRequest,
          true
        )
      }
    }
    if (context.chargingStation.stationInfo?.ocppStrictCompliance !== false) {
      context.chargingStation.ocppRequestService.validateRequestPayload(
        context.chargingStation,
        RequestCommand.STOP_TRANSACTION,
        context.stopTransactionSnapshot
      )
    }
  }

  private static meterValueHasPublicKey (meterValue: unknown): boolean {
    if (
      typeof meterValue !== 'object' ||
      meterValue == null ||
      !('sampledValue' in meterValue) ||
      !Array.isArray(meterValue.sampledValue)
    ) {
      return false
    }
    return meterValue.sampledValue.some((sampledValue: unknown) => {
      if (typeof sampledValue !== 'object' || sampledValue == null) return false
      const { format, value } = sampledValue as Partial<OCPP16SampledValue>
      if (format !== OCPP16MeterValueFormat.SIGNED_DATA || typeof value !== 'string') return false
      try {
        const signedMeterValue = JSON.parse(value) as unknown
        return (
          typeof signedMeterValue === 'object' &&
          signedMeterValue != null &&
          'publicKey' in signedMeterValue &&
          isNotEmptyString(signedMeterValue.publicKey)
        )
      } catch {
        return false
      }
    })
  }

  private static normalizeStopTransactionTimestamp (timestamp: unknown): Date {
    if (
      timestamp instanceof Date &&
      Number.isFinite(timestamp.getTime()) &&
      hasOcppTimestampYear(timestamp)
    ) {
      return timestamp
    }
    if (typeof timestamp === 'string') {
      const normalizedTimestamp = parseStopTransactionTimestamp(timestamp)
      if (normalizedTimestamp != null) return normalizedTimestamp
    }
    throw new OCPPError(
      ErrorType.FORMAT_VIOLATION,
      `${moduleName}.stopTransactionOnConnector: Invalid StopTransaction timestamp`,
      RequestCommand.STOP_TRANSACTION
    )
  }

  private static readSigningConfigForConnector (
    chargingStation: ChargingStation,
    connectorId: number
  ): SigningConfig | undefined {
    const publicKeyHex = getConfigurationKey(
      chargingStation,
      `${OCPP16VendorParametersKey.MeterPublicKey}${connectorId.toString()}`
    )?.value
    const configuredSigningMethod = getConfigurationKey(
      chargingStation,
      OCPP16VendorParametersKey.SigningMethod
    )?.value

    const prerequisiteResult = validateSigningPrerequisites(publicKeyHex, configuredSigningMethod)
    if (!prerequisiteResult.enabled) {
      logger.debug(
        `${chargingStation.logPrefix()} OCPP16ServiceUtils.readSigningConfigForConnector: Signed meter values disabled for connector ${connectorId.toString()}: ${prerequisiteResult.reason}`
      )
      return undefined
    }

    return {
      meterSerialNumber: chargingStation.stationInfo?.meterSerialNumber ?? 'SIMULATOR',
      publicKeyHex,
      publicKeyWithSignedMeterValue: parsePublicKeyWithSignedMeterValue(
        getConfigurationKey(
          chargingStation,
          OCPP16VendorParametersKey.PublicKeyWithSignedMeterValue
        )?.value
      ),
      signingMethod: prerequisiteResult.signingMethod,
    }
  }

  /**
   * Reconciles the StopTransaction delivery state after a predecessor MeterValues rejection.
   * @param context - Stop transaction delivery context
   * @param timestamp - Normalized StopTransaction timestamp
   * @returns `true` when the re-materialized StopTransaction payload is retained
   */
  private static reconcileStopTransaction (
    context: StopTransactionDeliveryContext,
    timestamp: Date
  ): boolean {
    const previousSnapshot = context.stopTransactionSnapshot
    const previousPublicKeyDeliveryToken = context.publicKeyDeliveryToken
    const previousPublicKeySentInTransaction =
      context.connectorStatus.publicKeySentInTransaction === true
    const previousTerminalMeterValuesRequest = context.terminalMeterValuesRequest
    const previousFallbackSnapshot = context.stopTransactionFallbackSnapshot
    const previousStopTransactionHasPublicKey = context.stopTransactionHasPublicKey
    const previousTerminalMeterValuesHasPublicKey = context.terminalMeterValuesHasPublicKey
    const previousStrictEndMeterValueIsSolePublicKeyCarrier =
      context.strictEndMeterValueIsSolePublicKeyCarrier
    const previousStopTransactionIntervalState = context.stopTransactionIntervalState
    const previousStopTransactionIntervalRestored = context.stopTransactionIntervalRestored
    const previousIntervalBaselines =
      context.connectorStatus.transactionEnergyActiveImportIntervalBaselines == null
        ? undefined
        : { ...context.connectorStatus.transactionEnergyActiveImportIntervalBaselines }
    const previousIntervalCarry =
      context.connectorStatus.transactionEnergyActiveImportIntervalCarry == null
        ? undefined
        : { ...context.connectorStatus.transactionEnergyActiveImportIntervalCarry }
    OCPP16ServiceUtils.restoreStopTransactionInterval(context)
    releasePublicKeyDelivery(context.publicKeyDeliveryToken)
    context.publicKeyDeliveryToken = undefined
    context.terminalMeterValuesRequest = undefined
    context.stopTransactionFallbackSnapshot = undefined
    OCPP16ServiceUtils.materializeStopTransaction(context, timestamp)
    if (
      context.stopDeliveryState.buffered &&
      previousSnapshot != null &&
      context.stopTransactionSnapshot != null &&
      !context.chargingStation.replaceBufferedRequestPayload(
        RequestCommand.STOP_TRANSACTION,
        previousSnapshot,
        context.stopTransactionSnapshot
      )
    ) {
      // Replay already owns the previous frame; keep local delivery state aligned with it.
      releasePublicKeyDelivery(context.publicKeyDeliveryToken)
      context.publicKeyDeliveryToken = previousPublicKeyDeliveryToken
      context.connectorStatus.publicKeySentInTransaction = previousPublicKeySentInTransaction
      context.terminalMeterValuesRequest = previousTerminalMeterValuesRequest
      context.stopTransactionFallbackSnapshot = previousFallbackSnapshot
      context.stopTransactionHasPublicKey = previousStopTransactionHasPublicKey
      context.terminalMeterValuesHasPublicKey = previousTerminalMeterValuesHasPublicKey
      context.strictEndMeterValueIsSolePublicKeyCarrier =
        previousStrictEndMeterValueIsSolePublicKeyCarrier
      context.stopTransactionIntervalState = previousStopTransactionIntervalState
      context.stopTransactionIntervalRestored = previousStopTransactionIntervalRestored
      if (previousIntervalBaselines == null) {
        delete context.connectorStatus.transactionEnergyActiveImportIntervalBaselines
      } else {
        context.connectorStatus.transactionEnergyActiveImportIntervalBaselines =
          previousIntervalBaselines
      }
      if (previousIntervalCarry == null) {
        delete context.connectorStatus.transactionEnergyActiveImportIntervalCarry
      } else {
        context.connectorStatus.transactionEnergyActiveImportIntervalCarry = previousIntervalCarry
      }
      context.stopTransactionSnapshot = previousSnapshot
      return false
    }
    context.deferredPredecessorRejection = false
    return true
  }

  private static removePublicKeys (
    meterValues: OCPP16MeterValue[] | undefined
  ): OCPP16MeterValue[] | undefined {
    return meterValues?.map(meterValue => ({
      ...meterValue,
      sampledValue: meterValue.sampledValue.map(sampledValue => {
        if (sampledValue.format !== OCPP16MeterValueFormat.SIGNED_DATA) return sampledValue
        try {
          const signedMeterValue = JSON.parse(sampledValue.value) as OCPP16SignedMeterValue
          if (!isNotEmptyString(signedMeterValue.publicKey)) return sampledValue
          return {
            ...sampledValue,
            value: JSON.stringify({ ...signedMeterValue, publicKey: '' }),
          }
        } catch {
          return sampledValue
        }
      }),
    }))
  }

  /**
   * Replaces the charging profile matching the given profile on a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier holding the charging profiles
   * @param cp - Charging profile to replace or retain
   * @returns Whether a matching profile was replaced
   */
  private static replaceMatchingChargingProfile (
    chargingStation: ChargingStation,
    connectorId: number,
    cp: OCPP16ChargingProfile
  ): boolean {
    if (!isNotEmptyArray(chargingStation.getConnectorStatus(connectorId)?.chargingProfiles)) {
      return false
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    let cpReplaced = false
    for (const [index, chargingProfile] of (connectorStatus?.chargingProfiles ?? []).entries()) {
      if (
        chargingProfile.chargingProfileId === cp.chargingProfileId ||
        (chargingProfile.stackLevel === cp.stackLevel &&
          chargingProfile.chargingProfilePurpose === cp.chargingProfilePurpose)
      ) {
        if (connectorStatus?.chargingProfiles != null) {
          connectorStatus.chargingProfiles[index] = cp
        }
        cpReplaced = true
      }
    }
    return cpReplaced
  }

  /**
   * Resolves the public key state of the StopTransaction payload and strips the duplicated public
   * keys from the transaction data under the once-per-transaction vendor configuration.
   * @param context - Public key state context
   * @returns The resolved public key state and the transaction data for the snapshot
   */
  private static resolveStopTransactionPublicKeyState (
    context: StopTransactionPublicKeyStateContext
  ): StopTransactionPublicKeyState {
    const oncePerTransactionPublicKey =
      parsePublicKeyWithSignedMeterValue(
        getConfigurationKey(
          context.chargingStation,
          OCPP16VendorParametersKey.PublicKeyWithSignedMeterValue
        )?.value
      ) === PublicKeyWithSignedMeterValueEnumType.OncePerTransaction
    const terminalMeterValuesHasPublicKey =
      context.transactionEndMeterValue != null &&
      OCPP16ServiceUtils.meterValueHasPublicKey(context.transactionEndMeterValue)
    let stopTransactionHasPublicKey =
      Array.isArray(context.transactionData) &&
      context.transactionData.some(meterValue =>
        OCPP16ServiceUtils.meterValueHasPublicKey(meterValue)
      )
    const transactionDataWithPublicKey = context.transactionData
    let transactionData = context.transactionData
    if (
      !context.hasTransactionDataOverride &&
      oncePerTransactionPublicKey &&
      context.strictEndMeterValueEnabled &&
      terminalMeterValuesHasPublicKey &&
      stopTransactionHasPublicKey
    ) {
      transactionData = OCPP16ServiceUtils.removePublicKeys(transactionData)
      stopTransactionHasPublicKey = false
    }
    const strictEndMeterValueIsSolePublicKeyCarrier =
      oncePerTransactionPublicKey &&
      context.strictEndMeterValueEnabled &&
      terminalMeterValuesHasPublicKey &&
      !stopTransactionHasPublicKey
    return {
      oncePerTransactionPublicKey,
      stopTransactionHasPublicKey,
      strictEndMeterValueIsSolePublicKeyCarrier,
      terminalMeterValuesHasPublicKey,
      transactionData,
      transactionDataWithPublicKey,
    }
  }

  /**
   * Restores the captured transaction interval state once for the stopping transaction.
   * @param context - Stop transaction delivery context
   */
  private static restoreStopTransactionInterval (context: StopTransactionDeliveryContext): void {
    if (context.stopTransactionIntervalRestored || context.stopTransactionIntervalState == null) {
      return
    }
    context.stopTransactionIntervalRestored = true
    restoreTransactionIntervalState(
      context.stopTransactionIntervalState,
      context.connectorStatus,
      'default'
    )
  }

  /**
   * Awaits the terminal MeterValues request outcome and, when the lifecycle aborts before
   * settlement, buffers the terminal MeterValues and flags the StopTransaction for buffering.
   * @param context - Stop transaction delivery context
   * @param meterValuesRequest - Terminal MeterValues request promise
   * @param terminalMeterValuesDelivery - Terminal MeterValues delivery state
   */
  private static async settleTerminalMeterValuesRequest (
    context: StopTransactionDeliveryContext,
    meterValuesRequest: Promise<MeterValuesResponse>,
    terminalMeterValuesDelivery: TerminalMeterValuesDelivery
  ): Promise<void> {
    const requestOutcome = await Promise.race([
      meterValuesRequest.then(() => 'settled' as const),
      terminalMeterValuesDelivery.lifecycleAbortPromise,
    ])
    if (requestOutcome === 'aborted') {
      context.bufferStopTransactionWithoutSending = OCPP16ServiceUtils.bufferCachedRequestPayload(
        context.chargingStation,
        RequestCommand.METER_VALUES,
        context.terminalMeterValuesRequest,
        new OCPPError(
          ErrorType.GENERIC_ERROR,
          'Charging station stopped while awaiting terminal MeterValues response',
          RequestCommand.METER_VALUES
        )
      )
      if (context.bufferStopTransactionWithoutSending) {
        terminalMeterValuesDelivery.deliveryState.buffered = true
        retainPublicKeyDelivery(context.publicKeyDeliveryToken)
      } else {
        await meterValuesRequest
        retainPublicKeyDelivery(context.publicKeyDeliveryToken)
      }
    } else {
      retainPublicKeyDelivery(context.publicKeyDeliveryToken)
    }
  }

  /**
   * Transfers the rejected terminal MeterValues public-key delivery to the StopTransaction
   * fallback snapshot.
   * @param context - Stop transaction delivery context
   * @returns `true` when the fallback snapshot owns the terminal public-key delivery
   */
  private static transferRejectedTerminalMeterValues (
    context: StopTransactionDeliveryContext
  ): boolean {
    if (context.terminalRejectionTransferred) return true
    if (
      context.stopTransactionFallbackSnapshot == null ||
      context.terminalMeterValuesRequest == null ||
      context.connectorStatus.transactionId !== context.rawTransactionId
    ) {
      return false
    }
    const previousStopTransactionSnapshot = context.stopTransactionSnapshot
    const previousToken = context.publicKeyDeliveryToken
    const replacementToken =
      transferPublicKeyDelivery(
        context.publicKeyDeliveryToken,
        context.stopTransactionFallbackSnapshot
      ) ??
      claimPublicKeyDelivery(
        context.connectorStatus,
        context.rawTransactionId,
        context.stopTransactionFallbackSnapshot,
        true
      )
    if (replacementToken == null) return false
    context.publicKeyDeliveryToken = replacementToken
    context.stopTransactionSnapshot = context.stopTransactionFallbackSnapshot
    context.stopTransactionHasPublicKey = true
    if (
      context.stopDeliveryState.buffered &&
      previousStopTransactionSnapshot != null &&
      !context.chargingStation.replaceBufferedRequestPayload(
        RequestCommand.STOP_TRANSACTION,
        previousStopTransactionSnapshot,
        context.stopTransactionSnapshot
      )
    ) {
      context.publicKeyDeliveryToken =
        transferPublicKeyDelivery(replacementToken, context.terminalMeterValuesRequest) ??
        previousToken
      context.stopTransactionSnapshot = previousStopTransactionSnapshot
      context.stopTransactionHasPublicKey = false
      return false
    }
    context.terminalRejectionTransferred = true
    return true
  }
}
