import { secondsToMilliseconds } from 'date-fns'

import {
  blockTransactionEventQueueEntry,
  buildConfigKey,
  type ChargingStation,
  clearTransactionEventQueueInFlight,
  enqueueBoundedTransactionEvent,
  type EnqueuedTransactionEventQueue,
  getConfigurationKey,
  getMutableSignedMeterValue,
  getRawSignedMeterValuePublicKey,
  getTransactionEventQueueBytes,
  hasQueuedEndedTransactionEvent,
  invalidateTransactionEventQueueAccounting,
  isTransactionEventQueueBlocked,
  isTransactionEventQueueStaged,
  markTransactionEventQueueDeliveryAttempted,
  queuedTransactionEventHasPublicKey,
  removeBoundedTransactionEvent,
  resetConnectorStatus,
  restoreRejectedTransactionEventIntervalCarry,
  setTransactionEventQueueInFlight,
  setTransactionEventQueueStaged,
  shiftBoundedTransactionEvent,
  transferDiscardedTransactionEventIntervalEnergy,
  unblockTransactionEventQueueEntry,
} from '../../../charging-station/index.js'
import {
  advanceConnectorEnergyRegister,
  advanceStationEnergyRegister,
  advanceTransactionEnergyRegister,
  canonicalizeCustomData,
  type CoherentSession,
  computeCoherentSampleAtTime,
  consumePendingSharedEnergy,
  getMeterValueUnitFamily,
  getRepresentedTransactionIntervalEnergyWh,
  getTransactionIntervalConsumptions,
  type MeterValueUnitFamily,
  recordPendingSharedEnergy,
  resolveInletToOutputEfficiency,
  resolveLinePhaseIndex,
  resolveMeterValueUnitScale,
  resolveRootSeed,
  type TransactionMeterValueDelivery,
  TransactionMeterValueDeliveryBarrier,
  type TransactionMeterValueDependency,
  truncateTransactionIntervalValue,
} from '../../../charging-station/meter-values/index.js'
import { BaseError, OCPPError } from '../../../exception/index.js'
import { OCPP_SCHEMA_SUBDIR } from '../../../resolveAssetsDir.js'
import {
  AvailabilityType,
  type ConfigurationKeyType,
  type ConnectorStatus,
  type ConnectorStatusEnum,
  CurrentType,
  ErrorType,
  type EvseStatus,
  isOCPP20MeterValue,
  type MeterValue,
  MeterValueLocation,
  OCPP20AuthorizationStatusEnumType,
  OCPP20ChargingStateEnumType,
  OCPP20ComponentName,
  OCPP20ConnectorStatusEnumType,
  type OCPP20EVSEType,
  type OCPP20GetVariableResultType,
  OCPP20IdTokenEnumType,
  type OCPP20IdTokenInfoType,
  type OCPP20IdTokenType,
  OCPP20IncomingRequestCommand,
  OCPP20LocationEnumType,
  OCPP20MeasurandEnumType,
  type OCPP20MeterValue,
  type OCPP20MeterValuesRequest,
  type OCPP20MeterValuesResponse,
  OCPP20OptionalVariableName,
  OCPP20ReadingContextEnumType,
  OCPP20ReasonEnumType,
  OCPP20RequestCommand,
  OCPP20RequiredVariableName,
  type OCPP20SampledValue,
  type OCPP20StatusNotificationRequest,
  OCPP20TransactionEventEnumType,
  type OCPP20TransactionEventOptions,
  type OCPP20TransactionEventRequest,
  type OCPP20TransactionEventResponse,
  type OCPP20TransactionType,
  OCPP20TriggerReasonEnumType,
  OCPP20UnitEnumType,
  OCPPVersion,
  type QueuedTransactionEvent,
  ReasonCodeEnumType,
  RequestCommand,
  type RequestParams,
  type SampledValueTemplate,
  type StartTransactionResult,
  type StatusNotificationOptions,
  type StopTransactionReason,
  type StopTransactionResult,
  type UUIDv4,
} from '../../../types/index.js'
import {
  buildPersistentTransactionEnergyIntervalState,
  clampToSafeTimerValue,
  clone,
  computeExponentialBackOffDelay,
  Constants,
  convertToBoolean,
  convertToInt,
  convertToIntOrNaN,
  ensureError,
  formatDurationMilliSeconds,
  generateUUID,
  getErrorMessage,
  interruptibleSleep,
  isEmpty,
  isNotEmptyArray,
  isNotEmptyString,
  logger,
  roundTo,
  sleep,
  validateIdentifierString,
} from '../../../utils/index.js'
import {
  mapOCPP20AuthorizationStatus,
  mapOCPP20TokenType,
  OCPPAuthServiceFactory,
} from '../auth/index.js'
import { sendPostTransactionStatus } from '../OCPPConnectorStatusOperations.js'
import {
  assertMeterValueBuilderResult,
  buildClockAlignedConnectorMeterValue,
  buildMeterValue,
  createPayloadConfigs,
  DC_STATION_AGGREGATION_DIRECTION,
  PayloadValidatorOptions,
} from '../OCPPServiceUtils.js'
import {
  claimPublicKeyDelivery,
  type PublicKeyDeliveryToken,
  releasePublicKeyDelivery,
  retainPublicKeyDelivery,
  transferPublicKeyDelivery,
} from '../OCPPSignedMeterValueUtils.js'
import { OCPP20Constants } from './OCPP20Constants.js'
import { mapStopReasonToOCPP20 } from './OCPP20RequestBuilders.js'
import { OCPP20VariableManager } from './OCPP20VariableManager.js'
import { getVariableMetadata } from './OCPP20VariableRegistry.js'

const moduleName = 'OCPP20ServiceUtils'

// Measurands that are not applicable to the station main power meter (evseId 0).
// J01.FR.14 note: "evseId = 0 (grid meter) will not have a Current.Offered or
// SoC measurand." Current.Offered/Power.Offered are "strictly speaking no
// measured values" (part2 note 1), so summing them into the grid aggregate is
// meaningless; State of Charge is battery-scoped.
const GRID_METER_INAPPLICABLE_MEASURANDS: Partial<Record<OCPP20MeasurandEnumType, true>> = {
  [OCPP20MeasurandEnumType.CURRENT_OFFERED]: true,
  [OCPP20MeasurandEnumType.POWER_OFFERED]: true,
  [OCPP20MeasurandEnumType.STATE_OF_CHARGE]: true,
}

interface QueuedTransactionEventDeliveryAttempt {
  attempted: boolean
  publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
}

interface QueuedTransactionEventDrainState {
  queueChanged: boolean
}

interface SendTransactionEventContext {
  readonly chargingStation: ChargingStation
  readonly connectorId: number
  readonly connectorStatus: ConnectorStatus
  readonly endedPredecessors: EndedTransactionEventPredecessors | undefined
  readonly eventType: OCPP20TransactionEventEnumType
  readonly evseId: number | undefined
  readonly options: Omit<OCPP20TransactionEventOptions, 'eventType'>
  publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
  readonly requestParams: RequestParams | undefined
  readonly startedOwnership: 'pending' | 'starting' | undefined
  readonly terminalDeliveryAbortSignal: AbortSignal | undefined
  readonly terminalDeliveryIsCurrent: (() => boolean) | undefined
  readonly transactionId: string
  transactionMeterValueDelivery: TransactionMeterValueDelivery | undefined
  readonly triggerReason: OCPP20TriggerReasonEnumType
}

interface StopTransactionOperation {
  readonly cancel: (error: OCPPError) => boolean
  readonly cancellationController: AbortController
  durableEndedEvent?: QueuedTransactionEvent
  readonly promise: Promise<OCPP20TransactionEventResponse>
  restorePreDurableEndedQueue?: () => boolean
  restoreRetrySensitiveState?: () => void
  readonly transactionId: string
}

interface TransactionEventDeliveryFailureContext extends Pick<
  TransactionEventDeliveryState,
  | 'context'
  | 'deliveryAttemptedByThisInvocation'
  | 'lifecycleAbortSignal'
  | 'publicKeyDeliveryToken'
  | 'stagedEvent'
  | 'transactionEventRequest'
> {
  readonly removeStagedEvent: () => void
}

interface TransactionEventDeliveryState {
  readonly context: SendTransactionEventContext
  deleteEmptyStagedQueue: boolean
  deliveryAttemptedByThisInvocation: boolean
  deliveryPending: boolean
  readonly isReservedTriggeredDelivery: boolean
  readonly lifecycleAbortSignal: AbortSignal
  predecessorReconciliationReady: boolean
  predecessorSettlement: Promise<void> | undefined
  publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
  readonly queuedBehindTransactionEventDelivery: boolean
  queueSnapshotRestored: boolean
  stagedEvent: QueuedTransactionEvent | undefined
  readonly transactionEventQueueSnapshot: TransactionEventQueueSnapshot | undefined
  transactionEventRequest: OCPP20TransactionEventRequest
  readonly transactionOwnedWhenQueued: boolean
  readonly webSocketOpen: boolean
}

interface TransactionEventQueueSnapshot {
  readonly publicKeySentInTransaction?: boolean
  readonly queue?: QueuedTransactionEvent[]
  readonly queuedEvents: readonly {
    readonly queuedEvent: QueuedTransactionEvent
    readonly value: QueuedTransactionEvent
  }[]
  readonly transactionEnergyActiveImportIntervalCarry?: Record<string, number>
}

interface TransactionTerminationCheckpoint {
  readonly publicKeySentInTransaction?: boolean
  readonly transactionEndedMeterValues?: MeterValue[]
  readonly transactionEndedSamplerRunning: boolean
  readonly transactionEnding?: boolean
  readonly transactionEnergyActiveImportIntervalBaselines?: Record<string, number>
  readonly transactionEnergyActiveImportIntervalCarry?: Record<string, number>
  readonly transactionEvseSent?: boolean
  readonly transactionIdTokenSent?: boolean
  readonly transactionSeqNo?: number
  readonly transactionUpdatedSamplerRunning: boolean
}

const captureTransactionEventQueueSnapshot = (
  connectorStatus: ConnectorStatus
): TransactionEventQueueSnapshot => {
  const queue = connectorStatus.transactionEventQueue
  return {
    publicKeySentInTransaction: connectorStatus.publicKeySentInTransaction,
    queue,
    queuedEvents: (queue ?? []).map(queuedEvent => ({
      queuedEvent,
      value: clone(queuedEvent),
    })),
    transactionEnergyActiveImportIntervalCarry:
      connectorStatus.transactionEnergyActiveImportIntervalCarry == null
        ? undefined
        : { ...connectorStatus.transactionEnergyActiveImportIntervalCarry },
  }
}

const restoreTransactionEventQueueSnapshot = (
  connectorStatus: ConnectorStatus,
  snapshot: TransactionEventQueueSnapshot
): void => {
  for (const { queuedEvent, value } of snapshot.queuedEvents) {
    for (const key of Object.keys(queuedEvent)) Reflect.deleteProperty(queuedEvent, key)
    Object.assign(queuedEvent, value)
  }
  if (snapshot.queue == null) {
    delete connectorStatus.transactionEventQueue
  } else {
    snapshot.queue.splice(
      0,
      snapshot.queue.length,
      ...snapshot.queuedEvents.map(({ queuedEvent }) => queuedEvent)
    )
    connectorStatus.transactionEventQueue = snapshot.queue
  }
  if (snapshot.publicKeySentInTransaction == null) {
    delete connectorStatus.publicKeySentInTransaction
  } else {
    connectorStatus.publicKeySentInTransaction = snapshot.publicKeySentInTransaction
  }
  if (snapshot.transactionEnergyActiveImportIntervalCarry == null) {
    delete connectorStatus.transactionEnergyActiveImportIntervalCarry
  } else {
    connectorStatus.transactionEnergyActiveImportIntervalCarry = {
      ...snapshot.transactionEnergyActiveImportIntervalCarry,
    }
  }
  invalidateTransactionEventQueueAccounting(connectorStatus)
}

const captureTransactionTerminationCheckpoint = (
  connectorStatus: ConnectorStatus,
  transactionEndingAtEntry: boolean | undefined,
  transactionUpdatedSamplerRunning: boolean
): TransactionTerminationCheckpoint => ({
  publicKeySentInTransaction: connectorStatus.publicKeySentInTransaction,
  transactionEndedMeterValues:
    connectorStatus.transactionEndedMeterValues == null
      ? undefined
      : clone(connectorStatus.transactionEndedMeterValues),
  transactionEndedSamplerRunning: connectorStatus.transactionEndedMeterValuesSetInterval != null,
  transactionEnding: transactionEndingAtEntry,
  transactionEnergyActiveImportIntervalBaselines:
    connectorStatus.transactionEnergyActiveImportIntervalBaselines == null
      ? undefined
      : { ...connectorStatus.transactionEnergyActiveImportIntervalBaselines },
  transactionEnergyActiveImportIntervalCarry:
    connectorStatus.transactionEnergyActiveImportIntervalCarry == null
      ? undefined
      : { ...connectorStatus.transactionEnergyActiveImportIntervalCarry },
  transactionEvseSent: connectorStatus.transactionEvseSent,
  transactionIdTokenSent: connectorStatus.transactionIdTokenSent,
  transactionSeqNo: connectorStatus.transactionSeqNo,
  transactionUpdatedSamplerRunning,
})

type TransactionEventDeliveryOutcome =
  | 'aborted'
  | 'exhausted'
  | 'offline'
  | 'ownership-lost'
  | 'pre-send-failed'
  | 'response-handling-failed'
  | 'write-ahead-failed'

class TransactionEventDeliveryError extends OCPPError {
  public readonly confirmedRejected: boolean
  public readonly definitelyUnsent: boolean
  public readonly outcome: TransactionEventDeliveryOutcome

  constructor (
    outcome: TransactionEventDeliveryOutcome,
    cause: unknown,
    confirmedRejected = false,
    definitelyUnsent = false
  ) {
    const error =
      cause instanceof OCPPError
        ? cause
        : new OCPPError(
          ErrorType.GENERIC_ERROR,
          getErrorMessage(cause),
          OCPP20RequestCommand.TRANSACTION_EVENT
        )
    super(error.code, error.message, error.command, error.details)
    this.confirmedRejected = confirmedRejected
    this.definitelyUnsent = definitelyUnsent
    this.outcome = outcome
  }
}

class TransactionEventQueueCapacityError extends OCPPError {
  constructor () {
    super(
      ErrorType.INTERNAL_ERROR,
      'TransactionEvent queue capacity exhausted by protected entries',
      OCPP20RequestCommand.TRANSACTION_EVENT
    )
  }
}

class TransactionEventSignedEvidenceError extends OCPPError {
  constructor () {
    super(
      ErrorType.INTERNAL_ERROR,
      'Signed terminal energy evidence is unavailable',
      OCPP20RequestCommand.TRANSACTION_EVENT
    )
  }
}

const isAbortSignalAborted = (signal?: AbortSignal): boolean => signal?.aborted === true

export const isOCPP20ConnectorStatus = (
  status: ConnectorStatusEnum
): status is OCPP20ConnectorStatusEnumType =>
  (Object.values(OCPP20ConnectorStatusEnumType) as readonly ConnectorStatusEnum[]).includes(status)

export interface RejectionReason {
  additionalInfo: string
  reasonCode: ReasonCodeEnumType
}

const hasQueuedEndedEvent = (connectorStatus: ConnectorStatus): boolean =>
  connectorStatus.transactionId != null &&
  hasQueuedEndedTransactionEvent(connectorStatus, connectorStatus.transactionId.toString())

export const isTransactionEnding = (connectorStatus: ConnectorStatus): boolean =>
  connectorStatus.transactionEnding === true || hasQueuedEndedEvent(connectorStatus)

const assertStartedTransactionOwnership = (
  chargingStation: ChargingStation,
  connectorStatus: ConnectorStatus,
  connectorId: number,
  evseId: number | undefined,
  transactionId: string,
  startedOwnership: 'pending' | 'starting',
  publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
): void => {
  let currentConnectorStatus: ConnectorStatus | undefined
  try {
    currentConnectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
  } catch {
    // A removed connector cannot still own this Started event.
  }
  if (
    currentConnectorStatus !== connectorStatus ||
    connectorStatus.transactionId?.toString() !== transactionId ||
    (startedOwnership === 'pending'
      ? connectorStatus.transactionPending !== true || connectorStatus.transactionStarting === true
      : connectorStatus.transactionStarting !== true) ||
    connectorStatus.transactionStarted === true ||
    isTransactionEnding(connectorStatus)
  ) {
    releasePublicKeyDelivery(publicKeyDeliveryToken)
    throw new TransactionEventDeliveryError(
      'ownership-lost',
      new BaseError('TransactionEvent(Started) no longer owns its pending transaction'),
      false,
      true
    )
  }
}

const hasOngoingTransaction = (connectorStatus: ConnectorStatus): boolean =>
  !isTransactionEnding(connectorStatus) &&
  (connectorStatus.transactionStarting === true ||
    (connectorStatus.transactionStarted === true && connectorStatus.transactionId != null))

const isDefinitelyUnsentPreSendOrWriteAheadFailure = (
  error: unknown
): error is TransactionEventDeliveryError =>
  error instanceof TransactionEventDeliveryError &&
  error.definitelyUnsent &&
  (error.outcome === 'write-ahead-failed' || error.outcome === 'pre-send-failed')

const isPreserveForReplayDeliveryError = (error: unknown): boolean =>
  error instanceof TransactionEventDeliveryError
    ? error.outcome === 'aborted' ||
      error.outcome === 'offline' ||
      error.outcome === 'response-handling-failed' ||
      error.outcome === 'pre-send-failed' ||
      (error.outcome === 'exhausted' && !error.confirmedRejected && !error.definitelyUnsent)
    : true

const isPreserveIntervalEnergyOnUpdatedFailure = (
  queuedEvent: QueuedTransactionEvent,
  deliveryError: TransactionEventDeliveryError
): boolean =>
  queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Updated &&
  (deliveryError.outcome === 'pre-send-failed' ||
    (deliveryError.outcome === 'exhausted' &&
      (deliveryError.confirmedRejected || deliveryError.definitelyUnsent)))

const isQueuedTransactionEventDeliveryBlocked = (queuedEvent: QueuedTransactionEvent): boolean =>
  isTransactionEventQueueBlocked(queuedEvent) || isTransactionEventQueueStaged(queuedEvent)

const isQueuedTransactionEventDeliveryEligible = (
  queuedEvent: QueuedTransactionEvent,
  eligibleEvents: ReadonlySet<QueuedTransactionEvent> | undefined
): boolean => eligibleEvents == null || eligibleEvents.has(queuedEvent)

const queuedTransactionEventHasRawSignedMeterValuePublicKey = (
  queuedEvent: QueuedTransactionEvent
): boolean =>
  queuedEvent.request.meterValue?.some(meterValue =>
    meterValue.sampledValue.some(sampledValue =>
      isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
    )
  ) === true

const requiresEndedMeterValuesWriteAheadRebuild = (queuedEvent: QueuedTransactionEvent): boolean =>
  queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Ended &&
  queuedEvent.meterValuePredecessorsPending === true &&
  queuedEvent.deliveryAttempted !== true

const getTransactionObservationInterval = (
  connectorStatus: ConnectorStatus,
  timestamp: Date,
  fallbackInterval: number
): number => {
  const previousUpdate =
    connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt ??
    connectorStatus.transactionStart
  return previousUpdate != null
    ? Math.max(0, timestamp.getTime() - previousUpdate.getTime())
    : fallbackInterval
}

interface EndedIntervalEnergyCoverage {
  readonly coveredDebtIntervals: readonly EnergyInterval[]
  readonly legacyCoveredEnergyWh: number
  readonly recoveryEnergyWh: number
}

interface EnergyInterval {
  end: number
  start: number
}

const getEnergyIntervalLength = ({ end, start }: EnergyInterval): number => Math.max(0, end - start)

const mergeEnergyIntervals = (intervals: readonly EnergyInterval[]): EnergyInterval[] => {
  const sortedIntervals = intervals
    .filter(interval => interval.end > interval.start)
    .map(interval => ({ ...interval }))
    .sort((left, right) => left.start - right.start || left.end - right.end)
  const mergedIntervals: EnergyInterval[] = []
  for (const interval of sortedIntervals) {
    const previousInterval = mergedIntervals.at(-1)
    if (previousInterval == null || interval.start > previousInterval.end) {
      mergedIntervals.push(interval)
    } else {
      previousInterval.end = Math.max(previousInterval.end, interval.end)
    }
  }
  return mergedIntervals
}

const subtractEnergyInterval = (
  intervals: readonly EnergyInterval[],
  coveredInterval: EnergyInterval | undefined
): EnergyInterval[] => {
  if (coveredInterval == null) return intervals.map(interval => ({ ...interval }))
  const remainingIntervals: EnergyInterval[] = []
  for (const interval of intervals) {
    if (coveredInterval.end <= interval.start || coveredInterval.start >= interval.end) {
      remainingIntervals.push({ ...interval })
      continue
    }
    if (coveredInterval.start > interval.start) {
      remainingIntervals.push({
        end: Math.min(interval.end, coveredInterval.start),
        start: interval.start,
      })
    }
    if (coveredInterval.end < interval.end) {
      remainingIntervals.push({
        end: interval.end,
        start: Math.max(interval.start, coveredInterval.end),
      })
    }
  }
  return remainingIntervals
}

const takeEnergyIntervals = (
  intervals: readonly EnergyInterval[],
  requestedEnergyWh: number
): EnergyInterval[] => {
  const selectedIntervals: EnergyInterval[] = []
  let remainingEnergyWh = requestedEnergyWh
  for (const interval of intervals) {
    if (remainingEnergyWh <= 0) break
    const intervalLength = getEnergyIntervalLength(interval)
    const selectedLength = Math.min(intervalLength, remainingEnergyWh)
    if (selectedLength > 0) {
      selectedIntervals.push({ end: interval.start + selectedLength, start: interval.start })
      remainingEnergyWh -= selectedLength
    }
  }
  return selectedIntervals
}

const getEnergyIntervalOverlap = (left: EnergyInterval, right: EnergyInterval): number =>
  Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start))

const buildEndedIntervalEnergyCoverage = (
  connectorStatus: ConnectorStatus,
  representedIntervals: readonly EnergyInterval[],
  unmappedRepresentedEnergyWh: number,
  previousCoverage?: EndedIntervalEnergyCoverage
): EndedIntervalEnergyCoverage => {
  const carry = connectorStatus.transactionEnergyActiveImportIntervalCarry ?? {}
  const baselines = connectorStatus.transactionEnergyActiveImportIntervalBaselines ?? {}
  const debtIntervals: EnergyInterval[] = []
  let maximumLegacyCarryWh = 0
  for (const [key, carryWh] of Object.entries(carry)) {
    if (!Number.isFinite(carryWh) || carryWh <= 0) continue
    const baselineWh = baselines[key]
    if (typeof baselineWh === 'number' && Number.isFinite(baselineWh)) {
      debtIntervals.push({ end: baselineWh, start: baselineWh - carryWh })
    } else {
      maximumLegacyCarryWh = Math.max(maximumLegacyCarryWh, carryWh)
    }
  }
  const mergedDebtIntervals = mergeEnergyIntervals(debtIntervals)
  const mergedRepresentedIntervals = mergeEnergyIntervals([
    ...(previousCoverage?.coveredDebtIntervals ?? []),
    ...representedIntervals,
  ])
  const uncoveredDebtIntervals = mergedRepresentedIntervals.reduce(
    (remainingIntervals, representedInterval) =>
      subtractEnergyInterval(remainingIntervals, representedInterval),
    mergedDebtIntervals
  )
  const uncoveredKnownEnergyWh = uncoveredDebtIntervals.reduce(
    (total, interval) => total + getEnergyIntervalLength(interval),
    0
  )
  const positionedRepresentedEnergyWh = mergedRepresentedIntervals.reduce(
    (total, interval) => total + getEnergyIntervalLength(interval),
    0
  )
  // Legacy carry without a baseline has no physical position. Treat legacy entries as
  // overlapping one another and with all represented energy so recovery remains conservative.
  const representedLegacyEnergyWh = Math.max(
    previousCoverage?.legacyCoveredEnergyWh ?? 0,
    positionedRepresentedEnergyWh + unmappedRepresentedEnergyWh
  )
  const uncoveredLegacyEnergyWh = Math.max(0, maximumLegacyCarryWh - representedLegacyEnergyWh)
  const recoveryEnergyWh = truncateTransactionIntervalValue(
    Math.max(uncoveredKnownEnergyWh, uncoveredLegacyEnergyWh)
  )
  const recoveryIntervals = takeEnergyIntervals(uncoveredDebtIntervals, recoveryEnergyWh)
  return {
    coveredDebtIntervals: mergeEnergyIntervals([
      ...mergedRepresentedIntervals,
      ...recoveryIntervals,
    ]),
    legacyCoveredEnergyWh: representedLegacyEnergyWh + recoveryEnergyWh,
    recoveryEnergyWh,
  }
}

const isEndedIntervalRecoverySigningRequired = (chargingStation: ChargingStation): boolean =>
  [OCPP20ComponentName.SampledDataCtrlr, OCPP20ComponentName.AlignedDataCtrlr].some(component =>
    convertToBoolean(
      getConfigurationKey(
        chargingStation,
        buildConfigKey(component, OCPP20OptionalVariableName.SignReadings)
      )?.value
    )
  )

const hasSignedTerminalImportRegister = (
  meterValues: readonly OCPP20MeterValue[] | undefined
): boolean =>
  meterValues?.some(meterValue =>
    meterValue.sampledValue.some(sampledValue => {
      const signedMeterValue = sampledValue.signedMeterValue
      return (
        sampledValue.context === OCPP20ReadingContextEnumType.TRANSACTION_END &&
        (sampledValue.measurand ?? OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER) ===
          OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER &&
        typeof sampledValue.value === 'number' &&
        Number.isFinite(sampledValue.value) &&
        signedMeterValue != null &&
        isNotEmptyString(signedMeterValue.encodingMethod) &&
        typeof signedMeterValue.publicKey === 'string' &&
        isNotEmptyString(signedMeterValue.signedMeterData) &&
        typeof signedMeterValue.signingMethod === 'string'
      )
    })
  ) === true

const getSharedEnergyObservationInterval = (
  connectors: [number, ConnectorStatus][],
  previousSharedEnergyUpdate: Date | undefined,
  timestamp: Date,
  fallbackInterval: number
): number => {
  let earliestTransactionUpdate: number | undefined
  for (const [, connectorStatus] of connectors) {
    if (!hasOngoingTransaction(connectorStatus)) continue
    const previousUpdate =
      connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt ??
      connectorStatus.transactionStart
    if (previousUpdate == null) continue
    earliestTransactionUpdate = Math.min(
      earliestTransactionUpdate ?? previousUpdate.getTime(),
      previousUpdate.getTime()
    )
  }
  const previousSharedUpdate = previousSharedEnergyUpdate?.getTime()
  const observationBaseline =
    previousSharedUpdate != null && earliestTransactionUpdate != null
      ? Math.max(previousSharedUpdate, earliestTransactionUpdate)
      : (previousSharedUpdate ?? earliestTransactionUpdate)
  return observationBaseline != null
    ? Math.max(0, timestamp.getTime() - observationBaseline)
    : fallbackInterval
}

const prorateSharedObservationEnergy = (
  energyWh: number,
  observationInterval: number,
  connectorStatus: ConnectorStatus,
  timestamp: Date,
  fallbackInterval: number
): number =>
  observationInterval > 0
    ? roundTo(
      energyWh *
          Math.min(
            1,
            getTransactionObservationInterval(connectorStatus, timestamp, fallbackInterval) /
              observationInterval
          ),
      2
    )
    : 0

const hasConfiguredEnergyMeasurand = (
  chargingStation: ChargingStation,
  measurandsKey: ConfigurationKeyType
): boolean => {
  const configuredMeasurands = getConfigurationKey(chargingStation, measurandsKey)?.value
  return (
    configuredMeasurands == null ||
    configuredMeasurands.split(',').some(measurand => {
      const normalizedMeasurand = measurand.trim()
      return (
        normalizedMeasurand === (OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER as string) ||
        normalizedMeasurand === (OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL as string)
      )
    })
  )
}

const consumeConnectorEnergySinceBaseline = (
  connectorStatus: ConnectorStatus,
  baselineKey: string,
  initialBaseline: number
): number => {
  const currentEnergy = connectorStatus.energyActiveImportRegisterValue ?? 0
  const baseline =
    connectorStatus.energyActiveImportIntervalBaselines?.[baselineKey] ?? initialBaseline
  connectorStatus.energyActiveImportIntervalBaselines ??= {}
  connectorStatus.energyActiveImportIntervalBaselines[baselineKey] = currentEnergy
  return Math.max(0, currentEnergy - baseline)
}

const hasConfiguredAlignedEnergyMeasurand = (chargingStation: ChargingStation): boolean =>
  hasConfiguredEnergyMeasurand(
    chargingStation,
    buildConfigKey(OCPP20ComponentName.AlignedDataCtrlr, OCPP20RequiredVariableName.Measurands)
  )

const getTransactionEnergyNominalInterval = (
  chargingStation: ChargingStation,
  fallbackInterval: number,
  overrides?: { txEndedInterval?: number; txUpdatedInterval?: number }
): number | undefined => {
  const txUpdatedMeasurandsKey = buildConfigKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20RequiredVariableName.TxUpdatedMeasurands
  )
  const txUpdatedInterval =
    overrides?.txUpdatedInterval ?? OCPP20ServiceUtils.getTxUpdatedInterval(chargingStation)
  if (
    txUpdatedInterval > 0 &&
    hasConfiguredEnergyMeasurand(chargingStation, txUpdatedMeasurandsKey)
  ) {
    return txUpdatedInterval
  }
  const txEndedMeasurandsKey = buildConfigKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20RequiredVariableName.TxEndedMeasurands
  )
  const txEndedInterval =
    overrides?.txEndedInterval ?? OCPP20ServiceUtils.getTxEndedInterval(chargingStation)
  if (txEndedInterval > 0 && hasConfiguredEnergyMeasurand(chargingStation, txEndedMeasurandsKey)) {
    return txEndedInterval
  }
  return fallbackInterval > 0 ? fallbackInterval : undefined
}

const getEnabledAlignedEnergyInterval = (chargingStation: ChargingStation): number | undefined => {
  if (
    !hasConfiguredAlignedEnergyMeasurand(chargingStation) ||
    !OCPP20ServiceUtils.readVariableAsBoolean(
      chargingStation,
      OCPP20ComponentName.AlignedDataCtrlr,
      OCPP20RequiredVariableName.Enabled,
      false
    )
  ) {
    return undefined
  }
  const intervalSeconds = OCPP20ServiceUtils.readAlignedDataIntervalSeconds(chargingStation)
  return intervalSeconds != null && intervalSeconds > 0
    ? secondsToMilliseconds(intervalSeconds)
    : undefined
}

const canAdvanceAlignedEnergy = (connectorStatus: ConnectorStatus): boolean =>
  connectorStatus.transactionRestored !== true &&
  connectorStatus.transactionEnding !== true &&
  !hasQueuedEndedEvent(connectorStatus) &&
  connectorStatus.transactionStarted === true &&
  connectorStatus.transactionId != null

const canContributeToSharedObservation = (
  connectorStatus: ConnectorStatus,
  context: OCPP20ReadingContextEnumType | undefined
): boolean =>
  canAdvanceAlignedEnergy(connectorStatus) ||
  (context === OCPP20ReadingContextEnumType.TRANSACTION_END &&
    hasOngoingTransaction(connectorStatus))

const resolveSharedEnergyOwnerConnectorId = (
  chargingStation: ChargingStation,
  connectors: [number, ConnectorStatus][],
  connectorId: number,
  context: OCPP20ReadingContextEnumType | undefined,
  coherentSession: CoherentSession | undefined,
  hasCoherentTransaction: boolean,
  isNewLegacySharedObservation: boolean,
  usesSharedEvseRegister: boolean
): number | undefined => {
  if (!usesSharedEvseRegister) return undefined
  if (hasCoherentTransaction) {
    if (coherentSession != null || context !== OCPP20ReadingContextEnumType.SAMPLE_CLOCK) {
      return connectorId
    }
    return (
      connectors.find(([, status]) => {
        return (
          canAdvanceAlignedEnergy(status) &&
          status.transactionId != null &&
          chargingStation.getCoherentSession(status.transactionId) == null
        )
      })?.[0] ?? connectors.find(([, status]) => canAdvanceAlignedEnergy(status))?.[0]
    )
  }
  return isNewLegacySharedObservation ? connectorId : undefined
}

const buildLegacySharedEnergyObservation = (
  chargingStation: ChargingStation,
  connectors: [number, ConnectorStatus][],
  evseId: number | undefined,
  context: OCPP20ReadingContextEnumType | undefined,
  meterValueTimestamp: Date,
  energyNominalInterval: number | undefined,
  interval: number,
  measurandsKey: ConfigurationKeyType | undefined,
  sharedEnergyRegisterWh: number | undefined,
  ownerSession: CoherentSession | undefined
): void => {
  if (ownerSession == null) return
  const legacyOwner = connectors.find(([, status]) => {
    return (
      canContributeToSharedObservation(status, context) &&
      status.transactionId != null &&
      chargingStation.getCoherentSession(status.transactionId) == null
    )
  })
  if (legacyOwner == null) return
  const [legacyConnectorId, legacyConnectorStatus] = legacyOwner
  const previousLegacyEnergyWh = Math.max(
    0,
    legacyConnectorStatus.transactionEnergyActiveImportRegisterValue ?? 0
  )
  const observationInterval = energyNominalInterval ?? interval
  const legacyObservationInterval = getTransactionObservationInterval(
    legacyConnectorStatus,
    meterValueTimestamp,
    observationInterval
  )
  buildMeterValue(chargingStation, {
    context: OCPP20ReadingContextEnumType.SAMPLE_PERIODIC,
    debug: false,
    identity: {
      advanceEnergy: false,
      connectorId: legacyConnectorId,
      deferEnergyInterval: true,
      energyNominalInterval,
      energyRegisterWhOverride: sharedEnergyRegisterWh,
      evseId,
      suppressSigning: true,
      timestamp: meterValueTimestamp,
    },
    interval,
    measurandsKey,
    transactionId: legacyConnectorStatus.transactionId,
  })
  const legacyObservationEnergyWh = Math.max(
    0,
    (legacyConnectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) - previousLegacyEnergyWh
  )
  recordPendingSharedEnergy(ownerSession, legacyObservationEnergyWh)
  for (const [otherLegacyConnectorId, otherLegacyStatus] of connectors) {
    if (
      otherLegacyConnectorId === legacyConnectorId ||
      !canContributeToSharedObservation(otherLegacyStatus, context) ||
      otherLegacyStatus.transactionId == null ||
      chargingStation.getCoherentSession(otherLegacyStatus.transactionId) != null ||
      (otherLegacyStatus.transactionEnergyActiveImportRegisterLastUpdatedAt != null &&
        otherLegacyStatus.transactionEnergyActiveImportRegisterLastUpdatedAt >= meterValueTimestamp)
    ) {
      continue
    }
    const peerObservationEnergyWh = prorateSharedObservationEnergy(
      legacyObservationEnergyWh,
      legacyObservationInterval,
      otherLegacyStatus,
      meterValueTimestamp,
      observationInterval
    )
    otherLegacyStatus.transactionEnergyActiveImportRegisterValue =
      Math.max(0, otherLegacyStatus.transactionEnergyActiveImportRegisterValue ?? 0) +
      peerObservationEnergyWh
    otherLegacyStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = meterValueTimestamp
  }
}

const distributeCoherentPendingSharedEnergy = (
  chargingStation: ChargingStation,
  connectors: [number, ConnectorStatus][],
  connectorId: number,
  evseId: number | undefined,
  context: OCPP20ReadingContextEnumType | undefined,
  observationInterval: number,
  ownerSession: CoherentSession | undefined,
  sharedEnergyOwnerConnectorId: number | undefined,
  meterValueTimestamp: Date,
  sharedEnergyRegisterWh: number | undefined
): number | undefined => {
  const sampledAtMs = meterValueTimestamp.getTime()
  for (const [otherConnectorId, otherConnectorStatus] of connectors) {
    if (
      otherConnectorId === connectorId ||
      !canContributeToSharedObservation(otherConnectorStatus, context)
    ) {
      continue
    }
    const otherTransactionId = otherConnectorStatus.transactionId
    const otherSession =
      otherTransactionId != null
        ? chargingStation.getCoherentSession(otherTransactionId)
        : undefined
    if (otherSession == null) continue
    const sample = computeCoherentSampleAtTime(
      chargingStation,
      otherConnectorStatus,
      otherSession,
      {
        intervalMs: observationInterval,
        nowMs: sampledAtMs,
        rootSeed: resolveRootSeed(chargingStation.stationInfo),
      },
      evseId
    )
    advanceTransactionEnergyRegister(otherConnectorStatus, sample.deltaEnergyWh)
    const pendingSharedEnergyWh = consumePendingSharedEnergy(otherSession, sample.deltaEnergyWh)
    if (ownerSession != null) {
      recordPendingSharedEnergy(ownerSession, pendingSharedEnergyWh)
    } else {
      const ownerStatus = connectors.find(
        ([candidateConnectorId]) => candidateConnectorId === sharedEnergyOwnerConnectorId
      )?.[1]
      advanceConnectorEnergyRegister(ownerStatus, pendingSharedEnergyWh)
      advanceStationEnergyRegister(
        chargingStation,
        evseId,
        otherSession.currentType,
        MeterValueLocation.OUTLET,
        pendingSharedEnergyWh
      )
      if (sharedEnergyRegisterWh != null) sharedEnergyRegisterWh += pendingSharedEnergyWh
    }
  }
  return sharedEnergyRegisterWh
}

const computeSharedObservationEnergyDelta = (
  connectors: [number, ConnectorStatus][],
  usesSharedEvseRegister: boolean,
  context: OCPP20ReadingContextEnumType | undefined,
  connectorId: number,
  sharedEnergyOwnerConnectorId: number | undefined,
  connectorStatus: ConnectorStatus | undefined,
  meterValueTimestamp: Date,
  sharedRegisterBeforeRequestedBuild: number | undefined
): number | undefined =>
  usesSharedEvseRegister &&
  context !== OCPP20ReadingContextEnumType.TRANSACTION_BEGIN &&
  connectorId === sharedEnergyOwnerConnectorId &&
  connectorStatus?.transactionEnergyActiveImportRegisterLastUpdatedAt?.getTime() ===
    meterValueTimestamp.getTime()
    ? Math.max(
      0,
      connectors.reduce(
        (total, [, status]) => total + Math.max(0, status.energyActiveImportRegisterValue ?? 0),
        0
      ) - (sharedRegisterBeforeRequestedBuild ?? 0)
    )
    : undefined

const recordSharedObservationEnergy = (
  chargingStation: ChargingStation,
  connectors: [number, ConnectorStatus][],
  connectorId: number,
  evseStatus: EvseStatus | undefined,
  context: OCPP20ReadingContextEnumType | undefined,
  sharedObservationEnergyWh: number | undefined,
  sharedEnergyInterval: number,
  previousSharedEnergyUpdate: Date | undefined,
  meterValueTimestamp: Date,
  observationInterval: number,
  coherentSession: CoherentSession | undefined
): void => {
  if (sharedObservationEnergyWh == null) return
  if (evseStatus != null && sharedObservationEnergyWh > 0) {
    evseStatus.energyActiveImportRegisterValue =
      Math.max(0, evseStatus.energyActiveImportRegisterValue ?? 0) + sharedObservationEnergyWh
  }
  if (
    evseStatus != null &&
    (previousSharedEnergyUpdate == null || meterValueTimestamp > previousSharedEnergyUpdate)
  ) {
    evseStatus.energyActiveImportRegisterLastUpdatedAt = meterValueTimestamp
  }
  if (coherentSession == null) {
    for (const [otherConnectorId, otherConnectorStatus] of connectors) {
      if (
        otherConnectorId === connectorId ||
        otherConnectorStatus.transactionId == null ||
        chargingStation.getCoherentSession(otherConnectorStatus.transactionId) != null ||
        (!canAdvanceAlignedEnergy(otherConnectorStatus) &&
          !(
            context === OCPP20ReadingContextEnumType.TRANSACTION_END &&
            hasOngoingTransaction(otherConnectorStatus)
          )) ||
        (otherConnectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt != null &&
          otherConnectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt >=
            meterValueTimestamp)
      ) {
        continue
      }
      const peerObservationEnergyWh = prorateSharedObservationEnergy(
        sharedObservationEnergyWh,
        sharedEnergyInterval,
        otherConnectorStatus,
        meterValueTimestamp,
        observationInterval
      )
      otherConnectorStatus.transactionEnergyActiveImportRegisterValue =
        Math.max(0, otherConnectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) +
        peerObservationEnergyWh
      otherConnectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = meterValueTimestamp
    }
  }
}

export interface IntervalBaselineRestore {
  consumed?: number
  generation?: string
  key: object
  restore: (consumed: number) => void
}

export interface TriggeredTransactionEventDeliveryReservation {
  readonly release: () => void
  readonly run: (operation: () => Promise<void>) => Promise<void>
}

interface ClockAlignedMeterValuesSendState {
  inFlight?: Promise<void>
  inFlightRequiresExactDelivery?: boolean
  pending?: PendingClockAlignedMeterValuesRequest
  triggerReserved?: boolean
}

interface ClockAlignedRequestResponseState {
  confirmedRejected: boolean
  received: boolean
  sent: boolean
  transportErrorAmbiguous: boolean
  transportErrorClassified: boolean
}

interface EndedTransactionEventPredecessors {
  readonly dependencies: readonly TransactionMeterValueDependency[]
  readonly onPersisted?: (queuedEvent: QueuedTransactionEvent) => void
  readonly onRolledBack?: () => void
  readonly onStaging?: (restoreQueue: () => boolean) => void
}

interface PendingClockAlignedMeterValuesRequest {
  publicKeyDeliveryTokens: PublicKeyDeliveryToken[]
  request: OCPP20MeterValuesRequest
  responseTimeoutMs: number
  restoreIntervalBaselines: Map<object, IntervalBaselineRestore>
  settleCallbacks: ((definitivelyRejected: boolean) => void)[]
  settled?: boolean
  triggerMessage?: boolean
}

const clockAlignedRequestRequiresExactDelivery = (
  pending: Pick<
    PendingClockAlignedMeterValuesRequest,
    'publicKeyDeliveryTokens' | 'request' | 'triggerMessage'
  >
): boolean =>
  pending.triggerMessage === true ||
  isNotEmptyArray(pending.publicKeyDeliveryTokens) ||
  pending.request.meterValue.some(meterValue =>
    meterValue.sampledValue.some(sampledValue => sampledValue.signedMeterValue != null)
  )

const mergeIntervalBaselineRestores = (
  earlier: ReadonlyMap<object, IntervalBaselineRestore>,
  later: ReadonlyMap<object, IntervalBaselineRestore>
): Map<object, IntervalBaselineRestore> => {
  const merged = new Map(later)
  for (const [key, restore] of earlier) {
    const laterRestore = merged.get(key)
    if (laterRestore == null) {
      merged.set(key, restore)
    } else if (laterRestore.generation === restore.generation) {
      merged.set(key, {
        ...restore,
        consumed: (restore.consumed ?? 0) + (laterRestore.consumed ?? 0),
      })
    }
  }
  return merged
}

const runIntervalBaselineRestores = (
  chargingStation: ChargingStation,
  restores: ReadonlyMap<object, IntervalBaselineRestore>
): void => {
  if (isEmpty(restores)) return
  for (const { consumed = 0, restore } of [...restores.values()].toReversed()) {
    restore(consumed)
  }
  chargingStation.saveTransactionEventQueues()
}

const settlePendingClockAlignedRequest = (
  chargingStation: ChargingStation,
  state: ClockAlignedMeterValuesSendState,
  pending: PendingClockAlignedMeterValuesRequest,
  definitivelyRejected: boolean
): void => {
  if (pending.settled === true) return
  pending.settled = true
  if (state.pending === pending) delete state.pending
  if (definitivelyRejected) {
    runIntervalBaselineRestores(chargingStation, pending.restoreIntervalBaselines)
    for (const token of pending.publicKeyDeliveryTokens) releasePublicKeyDelivery(token)
  } else {
    for (const token of pending.publicKeyDeliveryTokens) retainPublicKeyDelivery(token)
  }
  for (const settle of pending.settleCallbacks) {
    try {
      settle(definitivelyRejected)
    } catch (error: unknown) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.settlePendingClockAlignedRequest: Error settling an aligned MeterValues owner:`,
        error
      )
    }
  }
}

const normalizeClockAlignedAdditiveSample = (
  sampledValue: OCPP20SampledValue,
  unitFamily: MeterValueUnitFamily
): OCPP20SampledValue => {
  const configuredUnit = sampledValue.unitOfMeasure?.unit
  const unitScale = resolveMeterValueUnitScale(
    sampledValue.measurand ?? OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
    configuredUnit,
    sampledValue.unitOfMeasure?.multiplier
  )
  return {
    ...sampledValue,
    unitOfMeasure: {
      ...sampledValue.unitOfMeasure,
      multiplier: 0,
      unit: unitFamily.baseUnit,
    },
    value: sampledValue.value * unitScale,
  }
}

const canPromoteOutletToInlet = (
  sampledValue: OCPP20SampledValue,
  currentType: CurrentType | undefined,
  dcProjectionDirection: 'export' | 'import' | undefined
): boolean =>
  sampledValue.location === OCPP20LocationEnumType.Outlet &&
  (currentType === CurrentType.DC
    ? dcProjectionDirection != null
    : sampledValue.measurand?.startsWith('Power.') === true ||
      sampledValue.measurand?.startsWith('Energy.') === true)

const projectSampleForStationAggregation = (
  sampledValue: OCPP20SampledValue,
  additiveUnitFamily: MeterValueUnitFamily,
  currentType: CurrentType | undefined,
  conversionEfficiency: number
): undefined | { explicitInlet: boolean; key: string; sampledValue: OCPP20SampledValue } => {
  const isOutlet = sampledValue.location === OCPP20LocationEnumType.Outlet
  const dcProjectionDirection =
    sampledValue.measurand == null
      ? undefined
      : DC_STATION_AGGREGATION_DIRECTION.get(sampledValue.measurand)
  const canPromote = canPromoteOutletToInlet(sampledValue, currentType, dcProjectionDirection)
  if (isOutlet && !canPromote) {
    return undefined
  }
  let projectedValue = sampledValue.value
  if (currentType === CurrentType.DC && canPromote) {
    projectedValue =
      dcProjectionDirection === 'import'
        ? sampledValue.value / conversionEfficiency
        : sampledValue.value * conversionEfficiency
  }
  const normalizedSample = canPromote
    ? {
        ...sampledValue,
        location: OCPP20LocationEnumType.Inlet,
        value: projectedValue,
      }
    : sampledValue
  const unitNormalizedSample = normalizeClockAlignedAdditiveSample(
    normalizedSample,
    additiveUnitFamily
  )
  const key = JSON.stringify([
    unitNormalizedSample.measurand,
    unitNormalizedSample.context,
    unitNormalizedSample.location,
    unitNormalizedSample.phase,
    canonicalizeCustomData(unitNormalizedSample.customData),
  ])
  return {
    explicitInlet: sampledValue.location === OCPP20LocationEnumType.Inlet,
    key,
    sampledValue: normalizedSample,
  }
}

const normalizePhysicalMeterValueForStationAggregation = (
  meterValue: OCPP20MeterValue,
  currentType: CurrentType | undefined,
  conversionEfficiency: number
): OCPP20MeterValue => {
  const selectedSamples = new Map<
    string,
    { explicitInlet: boolean; sampledValue: OCPP20SampledValue }
  >()
  const passthroughSamples: OCPP20SampledValue[] = []
  for (const sampledValue of meterValue.sampledValue) {
    const additiveUnitFamily = getMeterValueUnitFamily(
      sampledValue.measurand,
      sampledValue.unitOfMeasure?.unit
    )
    if (additiveUnitFamily == null) {
      passthroughSamples.push(sampledValue)
      continue
    }
    const projectedSample = projectSampleForStationAggregation(
      sampledValue,
      additiveUnitFamily,
      currentType,
      conversionEfficiency
    )
    if (projectedSample == null) {
      passthroughSamples.push(sampledValue)
      continue
    }
    const { explicitInlet, key } = projectedSample
    const existing = selectedSamples.get(key)
    if (existing == null || (!existing.explicitInlet && explicitInlet)) {
      selectedSamples.set(key, { explicitInlet, sampledValue: projectedSample.sampledValue })
    }
  }
  return {
    ...meterValue,
    sampledValue: [
      ...passthroughSamples,
      ...[...selectedSamples.values()].map(({ sampledValue }) => sampledValue),
    ],
  }
}

// An EVSE template describes one physical observation even when its additive
// samples are copied into multiple connector-scoped TransactionEvent payloads.
const filterDuplicateSharedEvseSamples = (
  meterValue: OCPP20MeterValue,
  seenSamples: Set<string>,
  registersOnly = false
): OCPP20MeterValue => ({
  ...meterValue,
  sampledValue: meterValue.sampledValue.filter(sampledValue => {
    if (registersOnly && sampledValue.measurand?.endsWith('.Register') !== true) return true
    const unitFamily = getMeterValueUnitFamily(
      sampledValue.measurand,
      sampledValue.unitOfMeasure?.unit
    )
    if (unitFamily == null) return true
    const normalizedSample = normalizeClockAlignedAdditiveSample(sampledValue, unitFamily)
    const identity = JSON.stringify([
      normalizedSample.measurand,
      normalizedSample.context,
      normalizedSample.location,
      normalizedSample.phase,
      canonicalizeCustomData(normalizedSample.customData),
      normalizedSample.unitOfMeasure?.unit,
      normalizedSample.unitOfMeasure?.multiplier,
    ])
    if (seenSamples.has(identity)) return false
    seenSamples.add(identity)
    return true
  }),
})

const isClockAlignedIntervalSample = (sampledValue: OCPP20SampledValue): boolean =>
  sampledValue.measurand?.startsWith('Energy.') === true &&
  sampledValue.measurand.endsWith('.Interval')

const clockAlignedSampleIdentity = (sampledValue: OCPP20SampledValue): string =>
  JSON.stringify([
    sampledValue.measurand,
    sampledValue.context,
    sampledValue.location,
    sampledValue.phase,
    canonicalizeCustomData(sampledValue.customData),
    sampledValue.unitOfMeasure?.unit,
    sampledValue.unitOfMeasure?.multiplier,
  ])

const coalescePreviousMeterValues = (
  previousMeterValues: readonly OCPP20MeterValue[],
  intervalSamplesByIdentity: Map<string, OCPP20SampledValue>,
  sampledValue: OCPP20SampledValue[]
): OCPP20MeterValue[] => {
  const preservedSignedMeterValues: OCPP20MeterValue[] = []
  for (const meterValue of previousMeterValues) {
    const signedSamples: OCPP20SampledValue[] = []
    for (const previousSample of meterValue.sampledValue) {
      if (previousSample.signedMeterValue != null) {
        signedSamples.push(clone(previousSample))
        continue
      }
      if (!isClockAlignedIntervalSample(previousSample)) continue
      const identity = clockAlignedSampleIdentity(previousSample)
      const currentSample = intervalSamplesByIdentity.get(identity)
      if (currentSample == null) {
        const preservedSample = { ...previousSample }
        sampledValue.push(preservedSample)
        intervalSamplesByIdentity.set(identity, preservedSample)
      } else {
        currentSample.value += previousSample.value
      }
    }
    if (isNotEmptyArray(signedSamples)) {
      preservedSignedMeterValues.push({ ...meterValue, sampledValue: signedSamples })
    }
  }
  return preservedSignedMeterValues
}

const coalesceClockAlignedMeterValuesRequests = (
  previous: OCPP20MeterValuesRequest,
  next: OCPP20MeterValuesRequest
): OCPP20MeterValuesRequest => {
  const targetMeterValue = next.meterValue.at(-1)
  if (targetMeterValue == null) return next
  const sampledValue = targetMeterValue.sampledValue.map(sample => ({ ...sample }))
  const intervalSamplesByIdentity = new Map<string, OCPP20SampledValue>()
  for (const sample of sampledValue) {
    if (!isClockAlignedIntervalSample(sample) || sample.signedMeterValue != null) continue
    intervalSamplesByIdentity.set(clockAlignedSampleIdentity(sample), sample)
  }
  return {
    ...next,
    meterValue: [
      ...coalescePreviousMeterValues(previous.meterValue, intervalSamplesByIdentity, sampledValue),
      ...next.meterValue.slice(0, -1),
      { ...targetMeterValue, sampledValue },
    ],
  }
}

const COLLECTED_ENDED_METER_VALUES_HEADROOM_RATIO = 0.75
const MAX_COLLECTED_ENDED_METER_VALUES = Math.floor(
  Constants.MAX_TRANSACTION_EVENT_QUEUE_LENGTH * COLLECTED_ENDED_METER_VALUES_HEADROOM_RATIO
)
const MAX_COLLECTED_ENDED_METER_VALUE_BYTES = Math.floor(
  Constants.MAX_TRANSACTION_EVENT_QUEUE_BYTES * COLLECTED_ENDED_METER_VALUES_HEADROOM_RATIO
)
interface ClockAlignedIntervalTotals {
  retainedIntervalTotals: Map<string, number>
  retainedUnsignedSamples: Map<string, OCPP20SampledValue>
}
interface CollectedEndedMeterValueRetention {
  firstSignedIndex?: number
  intervalTotals: Map<string, { readonly sample: OCPP20SampledValue; total: number }>
  latestSignedIndex?: number
  publicKeyIndex?: number
}
interface CollectedEndedMeterValuesAccounting {
  bytes: number
  last?: OCPP20MeterValue
  length: number
  meterValues: OCPP20MeterValue[]
}
const collectedEndedMeterValuesAccounting = new WeakMap<
  ConnectorStatus,
  CollectedEndedMeterValuesAccounting
>()

const refreshCollectedEndedMeterValuesAccounting = (
  connectorStatus: ConnectorStatus,
  meterValue: OCPP20MeterValue
): CollectedEndedMeterValuesAccounting | undefined => {
  const meterValues = connectorStatus.transactionEndedMeterValues as OCPP20MeterValue[] | undefined
  if (meterValues == null) return
  let accounting = collectedEndedMeterValuesAccounting.get(connectorStatus)
  if (
    accounting?.meterValues !== meterValues ||
    accounting.length !== meterValues.length ||
    accounting.last !== meterValues.at(-1)
  ) {
    accounting = {
      bytes: getCollectedMeterValuesBytes(meterValues),
      last: meterValues.at(-1),
      length: meterValues.length,
      meterValues,
    }
  }
  const serializedMeterValueBytes = Buffer.byteLength(JSON.stringify(meterValue), 'utf8')
  accounting.bytes += serializedMeterValueBytes + (isEmpty(meterValues) ? 0 : 1)
  meterValues.push(meterValue)
  accounting.last = meterValue
  accounting.length = meterValues.length
  collectedEndedMeterValuesAccounting.set(connectorStatus, accounting)
  return accounting
}

const updateRetentionForSample = (
  retention: CollectedEndedMeterValueRetention,
  meterValueIndex: number,
  sampledValue: OCPP20SampledValue
): void => {
  if (sampledValue.signedMeterValue != null) {
    retention.firstSignedIndex ??= meterValueIndex
    retention.latestSignedIndex = meterValueIndex
    if (
      retention.publicKeyIndex == null &&
      isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
    ) {
      retention.publicKeyIndex = meterValueIndex
    }
  }
  if (!isClockAlignedIntervalSample(sampledValue) || !Number.isFinite(sampledValue.value)) {
    return
  }
  const identity = clockAlignedSampleIdentity({ ...sampledValue, signedMeterValue: undefined })
  const total = retention.intervalTotals.get(identity)
  if (total == null) {
    retention.intervalTotals.set(identity, { sample: sampledValue, total: sampledValue.value })
  } else {
    total.total += sampledValue.value
  }
}

const collectEndedMeterValueRetention = (
  meterValues: OCPP20MeterValue[]
): CollectedEndedMeterValueRetention => {
  const retention: CollectedEndedMeterValueRetention = {
    intervalTotals: new Map(),
  }
  for (const [meterValueIndex, collectedMeterValue] of meterValues.entries()) {
    for (const sampledValue of collectedMeterValue.sampledValue) {
      updateRetentionForSample(retention, meterValueIndex, sampledValue)
    }
  }
  return retention
}

const reconcileMissingIntervalEnergy = (
  latestMeterValue: OCPP20MeterValue,
  intervalTotals: Map<string, { readonly sample: OCPP20SampledValue; total: number }>,
  intervalTotalsState: ClockAlignedIntervalTotals
): void => {
  for (const [identity, { sample, total }] of intervalTotals) {
    const missingEnergy = total - (intervalTotalsState.retainedIntervalTotals.get(identity) ?? 0)
    if (missingEnergy === 0) continue
    const retainedSample = intervalTotalsState.retainedUnsignedSamples.get(identity)
    if (retainedSample != null) {
      retainedSample.value += missingEnergy
      continue
    }
    const aggregateSample = clone(sample)
    delete aggregateSample.signedMeterValue
    aggregateSample.value = missingEnergy
    latestMeterValue.sampledValue.push(aggregateSample)
  }
}

const getCollectedMeterValuesBytes = (meterValues: readonly OCPP20MeterValue[]): number =>
  Buffer.byteLength(JSON.stringify(meterValues), 'utf8')

const collectRetainedIntervalTotals = (
  retainedMeterValues: OCPP20MeterValue[]
): ClockAlignedIntervalTotals => {
  const intervalTotalsState: ClockAlignedIntervalTotals = {
    retainedIntervalTotals: new Map(),
    retainedUnsignedSamples: new Map(),
  }
  for (const retainedMeterValue of retainedMeterValues) {
    for (const sampledValue of retainedMeterValue.sampledValue) {
      if (!isClockAlignedIntervalSample(sampledValue) || !Number.isFinite(sampledValue.value)) {
        continue
      }
      const identity = clockAlignedSampleIdentity({ ...sampledValue, signedMeterValue: undefined })
      intervalTotalsState.retainedIntervalTotals.set(
        identity,
        (intervalTotalsState.retainedIntervalTotals.get(identity) ?? 0) + sampledValue.value
      )
      if (sampledValue.signedMeterValue == null) {
        intervalTotalsState.retainedUnsignedSamples.set(identity, sampledValue)
      }
    }
  }
  return intervalTotalsState
}

const appendBoundedCollectedEndedMeterValue = (
  connectorStatus: ConnectorStatus,
  meterValue: OCPP20MeterValue
): void => {
  const accounting = refreshCollectedEndedMeterValuesAccounting(connectorStatus, meterValue)
  if (accounting == null) return
  const meterValues = accounting.meterValues
  if (
    accounting.length <= MAX_COLLECTED_ENDED_METER_VALUES &&
    accounting.bytes <= MAX_COLLECTED_ENDED_METER_VALUE_BYTES
  ) {
    return
  }

  const retainedIndexes = new Set<number>([0, meterValues.length - 1])
  const retention = collectEndedMeterValueRetention(meterValues)
  for (const index of [
    retention.firstSignedIndex,
    retention.latestSignedIndex,
    retention.publicKeyIndex,
  ]) {
    if (index != null) retainedIndexes.add(index)
  }

  const retainedMeterValues = meterValues.filter((_, index) => retainedIndexes.has(index))
  const intervalTotalsState = collectRetainedIntervalTotals(retainedMeterValues)
  const latestMeterValue = retainedMeterValues.at(-1)
  if (latestMeterValue != null) {
    reconcileMissingIntervalEnergy(latestMeterValue, retention.intervalTotals, intervalTotalsState)
  }
  meterValues.splice(0, meterValues.length, ...retainedMeterValues)
  accounting.bytes = getCollectedMeterValuesBytes(meterValues)
  accounting.last = meterValues.at(-1)
  accounting.length = meterValues.length
}

const normalizeElectricalPhase = (phase: string | undefined): string | undefined => {
  const lineIndex = resolveLinePhaseIndex(phase)
  return lineIndex != null ? `L${lineIndex.toString()}` : phase
}

const filterUnconvertibleDcStationSamples = (
  sampledValues: OCPP20SampledValue[],
  physicalBaseline: readonly OCPP20SampledValue[],
  currentType: CurrentType | undefined
): OCPP20SampledValue[] => {
  if (currentType !== CurrentType.DC) return sampledValues
  return sampledValues.filter(sampledValue => {
    if (
      sampledValue.location == null ||
      (sampledValue.measurand != null &&
        DC_STATION_AGGREGATION_DIRECTION.has(sampledValue.measurand))
    ) {
      return true
    }
    const matchingSources = physicalBaseline.filter(
      source =>
        source.measurand === sampledValue.measurand &&
        source.context === sampledValue.context &&
        normalizeElectricalPhase(source.phase) === normalizeElectricalPhase(sampledValue.phase) &&
        canonicalizeCustomData(source.customData) ===
          canonicalizeCustomData(sampledValue.customData)
    )
    return (
      isEmpty(matchingSources) ||
      matchingSources.some(source => source.location === sampledValue.location)
    )
  })
}

interface ClockAlignedMeterSampleEntry {
  additive: boolean
  sampledValue: OCPP20SampledValue
}

const buildClockAlignedSampleKey = (sample: OCPP20SampledValue, additive: boolean): string =>
  JSON.stringify([
    sample.measurand,
    sample.context,
    sample.location,
    sample.phase,
    canonicalizeCustomData(sample.customData),
    ...(additive ? [] : [sample.unitOfMeasure?.unit, sample.unitOfMeasure?.multiplier]),
  ])

const buildClockAlignedSampleGroupKey = (sample: OCPP20SampledValue): string =>
  JSON.stringify([
    sample.measurand,
    sample.context,
    sample.location,
    sample.unitOfMeasure?.unit,
    sample.unitOfMeasure?.multiplier,
    canonicalizeCustomData(sample.customData),
  ])

const collectClockAlignedMeterSamples = (
  meterValue: OCPP20MeterValue
): Map<string, ClockAlignedMeterSampleEntry> => {
  const meterSamples = new Map<string, ClockAlignedMeterSampleEntry>()
  for (const sampledValue of meterValue.sampledValue) {
    const additiveUnitFamily = getMeterValueUnitFamily(
      sampledValue.measurand,
      sampledValue.unitOfMeasure?.unit
    )
    const normalizedSample =
      additiveUnitFamily != null
        ? normalizeClockAlignedAdditiveSample(sampledValue, additiveUnitFamily)
        : sampledValue
    meterSamples.set(buildClockAlignedSampleKey(normalizedSample, additiveUnitFamily != null), {
      additive: additiveUnitFamily != null,
      sampledValue: normalizedSample,
    })
  }
  return meterSamples
}

const accumulateClockAlignedGroupPhases = (
  groupKey: string,
  groupSamples: ClockAlignedMeterSampleEntry[],
  phaseOnlyGroups: Map<string, Map<string, OCPP20SampledValue>>
): void => {
  if (groupSamples.some(({ sampledValue }) => sampledValue.phase == null)) return
  const meterPhases = new Map<string, OCPP20SampledValue>()
  for (const { sampledValue } of groupSamples) {
    const lineMatch =
      sampledValue.phase == null ? null : /^L([123])(?:-N)?$/.exec(sampledValue.phase)
    const line = lineMatch?.[1]
    if (line != null && !meterPhases.has(line)) meterPhases.set(line, sampledValue)
  }
  const accumulatedPhases = phaseOnlyGroups.get(groupKey) ?? new Map<string, OCPP20SampledValue>()
  for (const [line, sampledValue] of meterPhases) {
    const existing = accumulatedPhases.get(line)
    if (existing == null) {
      accumulatedPhases.set(line, { ...sampledValue })
    } else {
      existing.value += sampledValue.value
    }
  }
  phaseOnlyGroups.set(groupKey, accumulatedPhases)
}

const accumulateClockAlignedPhaseGroups = (
  meterSamples: Map<string, ClockAlignedMeterSampleEntry>,
  phaseOnlyGroups: Map<string, Map<string, OCPP20SampledValue>>
): void => {
  const meterGroups = Map.groupBy(
    [...meterSamples.values()].filter(({ additive }) => additive),
    ({ sampledValue }) => buildClockAlignedSampleGroupKey(sampledValue)
  )
  for (const [groupKey, groupSamples] of meterGroups) {
    accumulateClockAlignedGroupPhases(groupKey, groupSamples, phaseOnlyGroups)
  }
}

const mergeClockAlignedMeterSamples = (
  meterSamples: Map<string, ClockAlignedMeterSampleEntry>,
  samples: Map<string, OCPP20SampledValue>
): void => {
  for (const [key, { additive, sampledValue }] of meterSamples) {
    const existing = samples.get(key)
    if (existing != null && additive) {
      existing.value += sampledValue.value
      continue
    }
    if (existing == null) {
      const aggregate = { ...sampledValue }
      delete aggregate.signedMeterValue
      samples.set(key, aggregate)
    }
  }
}

const addClockAlignedPhaseAggregate = (
  byLine: Map<string, OCPP20SampledValue>,
  numberOfPhases: number,
  samples: Map<string, OCPP20SampledValue>
): void => {
  if (byLine.size < Math.max(1, numberOfPhases)) return
  const values = [...byLine.values()]
  const first = values[0]
  const total = values.reduce((sum, sample) => sum + sample.value, 0)
  const aggregate = {
    ...first,
    phase: undefined,
    value: first.measurand?.startsWith('Current.') === true ? total / values.length : total,
  }
  delete aggregate.signedMeterValue
  const key = buildClockAlignedSampleKey(aggregate, true)
  const existing = samples.get(key)
  if (existing == null) {
    samples.set(key, aggregate)
  } else {
    existing.value += aggregate.value
  }
}

const aggregateClockAlignedSamples = (
  meterValues: readonly OCPP20MeterValue[],
  numberOfPhases: number
): OCPP20SampledValue[] => {
  const samples = new Map<string, OCPP20SampledValue>()
  const phaseOnlyGroups = new Map<string, Map<string, OCPP20SampledValue>>()

  for (const meterValue of meterValues) {
    const meterSamples = collectClockAlignedMeterSamples(meterValue)
    accumulateClockAlignedPhaseGroups(meterSamples, phaseOnlyGroups)
    mergeClockAlignedMeterSamples(meterSamples, samples)
  }

  for (const byLine of phaseOnlyGroups.values()) {
    addClockAlignedPhaseAggregate(byLine, numberOfPhases, samples)
  }
  return [...samples.values()]
}

interface BuiltTransactionEventRetryContext {
  readonly attempt: number
  readonly deliveryIsCurrent?: () => boolean
  readonly lifecycleAbortSignal?: AbortSignal
  readonly maximumAttempts: number
  readonly retryIntervalMs: number
  readonly retryTally: BuiltTransactionEventRetryTally
}

interface BuiltTransactionEventRetryTally {
  hadAmbiguousSentAttempt: boolean
  hadConfirmedRejectedAttempt: boolean
}

interface BuiltTransactionEventSendState {
  confirmedRejected: boolean
  responseReceived: boolean
  sent: boolean
  transportErrorAmbiguous: boolean
  transportErrorReported: boolean
}

interface ClockAlignedEvseSweepState {
  connectors: [number, ConnectorStatus][]
  connectorsInBuildOrder: [number, ConnectorStatus][]
  connectorStatuses: ConnectorStatus[]
  evseEnergyActiveImportRegisterValue: number | undefined
  evseId: number
  evseIntervalBaselineBeforeBuild: number | undefined
  evseIntervalBaselineKey: string
  evseIntervalBaselinesBeforeBuild: ClockAlignedIntervalBaselineSnapshot
  evseInTransaction: boolean
  evseStatus: EvseStatus
  hasConnectorStationBaselineAtStart: boolean
  hasValidEvseIntervalBaseline: boolean
  idleMeterConnectorId: number | undefined
  initialActiveIntervalSamples: Map<string, OCPP20SampledValue>
  initialCoherentIntervalTotals: Map<string, number>
  initialLegacyIntervalMaximums: Map<string, number>
  meterValues: OCPP20MeterValue[]
  physicalEvseRegisterSamples: Set<string> | undefined
  sampledValueTemplates: SampledValueTemplate[]
  sharedEnergyInterval: number
  sharedEvseEnergyOwnerConnectorId: number | undefined
  sharedIntervalObservationRecorded: boolean
  sharedOwnerSession: CoherentSession | undefined
  sharedOwnerStatus: ConnectorStatus | undefined
  stationIntervalBaselinesSeeded: boolean
  stationIntervalInitialBaselines: Map<number, number>
  suppressEvseEmission: boolean
  useInitialActiveIntervalObservation: boolean
  usesEvseMeterTemplate: boolean
}

interface ClockAlignedIntervalBaselineConsumption {
  evseIntervalBaseline: boolean
  stationIntervalBaseline: boolean
}

type ClockAlignedIntervalBaselineSnapshot = Map<ConnectorStatus, number | undefined>

interface ClockAlignedMeterValuesSweepContext {
  alignedEnergySamples: boolean
  alignedInterval: number
  alignedIntervalBaselineKey: string
  alignedIntervalEnergySamples: boolean
  canSendNonTransactional: boolean
  chargingStation: ChargingStation
  measurandsKey: ConfigurationKeyType
  pendingRequests: { evseId: number; send: () => Promise<void> }[]
  physicalMeterValues: OCPP20MeterValue[]
  responseTimeoutMs: number
  stationIntervalBaselineKey: string
  stationIntervalBaselinesBeforeBuild: ClockAlignedIntervalBaselineSnapshot
  timestamp: Date
  transactionEnergyNominalInterval: number | undefined
}

const captureIntervalBaselineSnapshot = (
  entries: Iterable<{ connectorStatus: ConnectorStatus }>,
  baselineKey: string
): ClockAlignedIntervalBaselineSnapshot =>
  new Map(
    [...entries].map(({ connectorStatus }) => [
      connectorStatus,
      connectorStatus.energyActiveImportIntervalBaselines?.[baselineKey],
    ])
  )

const restoreIntervalBaselineForKey = (
  connectorStatus: ConnectorStatus,
  baselineKey: string,
  baselinesBeforeBuild: ClockAlignedIntervalBaselineSnapshot
): void => {
  const baseline = baselinesBeforeBuild.get(connectorStatus)
  if (baseline == null) {
    const baselines = connectorStatus.energyActiveImportIntervalBaselines
    if (baselines != null) {
      const { [baselineKey]: _removed, ...remainingBaselines } = baselines
      connectorStatus.energyActiveImportIntervalBaselines = remainingBaselines
    }
  } else {
    connectorStatus.energyActiveImportIntervalBaselines ??= {}
    connectorStatus.energyActiveImportIntervalBaselines[baselineKey] = baseline
  }
}

const restoreIntervalBaselinesForKey = (
  baselineKey: string,
  baselinesBeforeBuild: ClockAlignedIntervalBaselineSnapshot
): void => {
  for (const connectorStatus of baselinesBeforeBuild.keys()) {
    restoreIntervalBaselineForKey(connectorStatus, baselineKey, baselinesBeforeBuild)
  }
}

const restoreEvseAggregateIntervalBaseline = (state: ClockAlignedEvseSweepState): void => {
  if (state.evseIntervalBaselineBeforeBuild == null) {
    delete state.evseStatus.energyActiveImportIntervalBaseline
  } else {
    state.evseStatus.energyActiveImportIntervalBaseline = state.evseIntervalBaselineBeforeBuild
  }
}

const isValidEvseIntervalBaseline = (baseline: number | undefined): baseline is number =>
  typeof baseline === 'number' && Number.isFinite(baseline) && baseline >= 0

const sumConnectorEnergyRegisters = (connectorStatuses: Iterable<ConnectorStatus>): number => {
  let total = 0
  for (const connectorStatus of connectorStatuses) {
    total += Math.max(0, connectorStatus.energyActiveImportRegisterValue ?? 0)
  }
  return total
}

const consumeConnectorsStationIntervalBaselines = (
  state: ClockAlignedEvseSweepState,
  stationIntervalBaselineKey: string
): number => {
  let total = 0
  for (const [connectorId, connectorStatus] of state.connectors) {
    total += consumeConnectorEnergySinceBaseline(
      connectorStatus,
      stationIntervalBaselineKey,
      state.stationIntervalInitialBaselines.get(connectorId) ?? 0
    )
  }
  return total
}

const buildStationClockAlignedSampleBaseline = (
  chargingStation: ChargingStation,
  physicalMeterValues: OCPP20MeterValue[]
): OCPP20SampledValue[] =>
  aggregateClockAlignedSamples(physicalMeterValues, chargingStation.getNumberOfPhases())
    .filter(
      sampledValue =>
        sampledValue.measurand == null ||
        GRID_METER_INAPPLICABLE_MEASURANDS[sampledValue.measurand] !== true
    )
    .sort(
      (left, right) =>
        Number(right.location === OCPP20LocationEnumType.Inlet) -
        Number(left.location === OCPP20LocationEnumType.Inlet)
    )

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class OCPP20ServiceUtils {
  private static readonly clockAlignedMeterValuesSendStates = new WeakMap<
    ChargingStation,
    Map<number, ClockAlignedMeterValuesSendState>
  >()

  private static readonly endedIntervalEnergyCoverages = new WeakMap<
    readonly OCPP20MeterValue[],
    EndedIntervalEnergyCoverage
  >()

  private static readonly incomingRequestSchemaNames: readonly [
    OCPP20IncomingRequestCommand,
    string
  ][] = [
    [OCPP20IncomingRequestCommand.CERTIFICATE_SIGNED, 'CertificateSigned'],
    [OCPP20IncomingRequestCommand.CHANGE_AVAILABILITY, 'ChangeAvailability'],
    [OCPP20IncomingRequestCommand.CLEAR_CACHE, 'ClearCache'],
    [OCPP20IncomingRequestCommand.CUSTOMER_INFORMATION, 'CustomerInformation'],
    [OCPP20IncomingRequestCommand.DATA_TRANSFER, 'DataTransfer'],
    [OCPP20IncomingRequestCommand.DELETE_CERTIFICATE, 'DeleteCertificate'],
    [OCPP20IncomingRequestCommand.GET_BASE_REPORT, 'GetBaseReport'],
    [OCPP20IncomingRequestCommand.GET_INSTALLED_CERTIFICATE_IDS, 'GetInstalledCertificateIds'],
    [OCPP20IncomingRequestCommand.GET_LOCAL_LIST_VERSION, 'GetLocalListVersion'],
    [OCPP20IncomingRequestCommand.GET_LOG, 'GetLog'],
    [OCPP20IncomingRequestCommand.GET_TRANSACTION_STATUS, 'GetTransactionStatus'],
    [OCPP20IncomingRequestCommand.GET_VARIABLES, 'GetVariables'],
    [OCPP20IncomingRequestCommand.INSTALL_CERTIFICATE, 'InstallCertificate'],
    [OCPP20IncomingRequestCommand.REQUEST_START_TRANSACTION, 'RequestStartTransaction'],
    [OCPP20IncomingRequestCommand.REQUEST_STOP_TRANSACTION, 'RequestStopTransaction'],
    [OCPP20IncomingRequestCommand.RESET, 'Reset'],
    [OCPP20IncomingRequestCommand.SEND_LOCAL_LIST, 'SendLocalList'],
    [OCPP20IncomingRequestCommand.SET_NETWORK_PROFILE, 'SetNetworkProfile'],
    [OCPP20IncomingRequestCommand.SET_VARIABLES, 'SetVariables'],
    [OCPP20IncomingRequestCommand.TRIGGER_MESSAGE, 'TriggerMessage'],
    [OCPP20IncomingRequestCommand.UNLOCK_CONNECTOR, 'UnlockConnector'],
    [OCPP20IncomingRequestCommand.UPDATE_FIRMWARE, 'UpdateFirmware'],
  ]

  private static readonly outgoingRequestSchemaNames: readonly [OCPP20RequestCommand, string][] = [
    [OCPP20RequestCommand.AUTHORIZE, 'Authorize'],
    [OCPP20RequestCommand.BOOT_NOTIFICATION, 'BootNotification'],
    [OCPP20RequestCommand.DATA_TRANSFER, 'DataTransfer'],
    [OCPP20RequestCommand.FIRMWARE_STATUS_NOTIFICATION, 'FirmwareStatusNotification'],
    [OCPP20RequestCommand.GET_15118_EV_CERTIFICATE, 'Get15118EVCertificate'],
    [OCPP20RequestCommand.GET_CERTIFICATE_STATUS, 'GetCertificateStatus'],
    [OCPP20RequestCommand.HEARTBEAT, 'Heartbeat'],
    [OCPP20RequestCommand.LOG_STATUS_NOTIFICATION, 'LogStatusNotification'],
    [OCPP20RequestCommand.METER_VALUES, 'MeterValues'],
    [OCPP20RequestCommand.NOTIFY_CUSTOMER_INFORMATION, 'NotifyCustomerInformation'],
    [OCPP20RequestCommand.NOTIFY_REPORT, 'NotifyReport'],
    [OCPP20RequestCommand.SECURITY_EVENT_NOTIFICATION, 'SecurityEventNotification'],
    [OCPP20RequestCommand.SIGN_CERTIFICATE, 'SignCertificate'],
    [OCPP20RequestCommand.STATUS_NOTIFICATION, 'StatusNotification'],
    [OCPP20RequestCommand.TRANSACTION_EVENT, 'TransactionEvent'],
  ]

  private static readonly pendingTransactionEventDeliveryCounts = new WeakMap<
    ConnectorStatus,
    Map<string, number>
  >()

  private static readonly replayedTransactionEventOwners = new WeakMap<
    OCPP20TransactionEventRequest,
    { connectorId: number; evseId: number }
  >()

  private static readonly replayedTransactionEventRequests =
    new WeakSet<OCPP20TransactionEventRequest>()

  private static readonly saturatedTransactionEventQueues = new WeakSet<ConnectorStatus>()
  private static readonly stopTransactionOperations = new WeakMap<
    ConnectorStatus,
    StopTransactionOperation
  >()

  private static readonly stopTransactionOperationsByStation = new WeakMap<
    ChargingStation,
    Set<StopTransactionOperation>
  >()

  private static readonly transactionEventQueueDrains = new WeakSet<ConnectorStatus>()
  private static readonly transactionEventSendChains = new WeakMap<
    ConnectorStatus,
    Promise<unknown>
  >()

  private static readonly transactionMeterValueDeliveries = new WeakMap<
    QueuedTransactionEvent,
    TransactionMeterValueDelivery
  >()

  private static readonly triggeredTransactionEventReservations = new WeakMap<
    ConnectorStatus,
    Set<string>
  >()

  /**
   * @param chargingStation - Target charging station for EVSE resolution
   * @param commandParams - StatusNotification input; `connectorStatus` takes precedence over `status`
   * @returns Formatted OCPP 2.0.1 StatusNotification request payload
   * @throws {OCPPError} When the EVSE id cannot be resolved or the connector status is missing/not a valid OCPP 2.0.1 status
   */
  public static buildStatusNotificationRequest (
    chargingStation: ChargingStation,
    commandParams: StatusNotificationOptions
  ): OCPP20StatusNotificationRequest {
    const { connectorId, evseId } = commandParams
    const connectorStatus = commandParams.connectorStatus ?? commandParams.status
    const resolvedEvseId = evseId ?? chargingStation.getEvseIdByConnectorId(connectorId)
    if (resolvedEvseId === undefined) {
      throw new OCPPError(
        ErrorType.INTERNAL_ERROR,
        `Cannot build status notification payload: evseId is undefined for connector ${connectorId.toString()}`,
        RequestCommand.STATUS_NOTIFICATION
      )
    }
    if (connectorStatus == null || !isOCPP20ConnectorStatus(connectorStatus)) {
      throw new OCPPError(
        ErrorType.INTERNAL_ERROR,
        `Cannot build status notification payload: invalid connector status for connector ${connectorId.toString()}`,
        RequestCommand.STATUS_NOTIFICATION
      )
    }
    return {
      connectorId,
      connectorStatus,
      evseId: resolvedEvseId,
      timestamp: new Date(),
    } satisfies OCPP20StatusNotificationRequest
  }

  /**
   * Build a transaction MeterValue while keeping a shared EVSE register single-writer.
   * @param chargingStation - Target charging station
   * @param options - Build configuration.
   * @param options.connectorId - EVSE-local connector identifier
   * @param options.evseId - EVSE identifier
   * @param options.transactionId - Active transaction identifier
   * @param options.interval - Sampling interval in milliseconds
   * @param options.measurandsKey - Configuration key selecting sampled measurands
   * @param options.context - MeterValue reading context
   * @param options.timestamp - Optional shared observation timestamp
   * @param options.energyNominalIntervalOverride - Optional cadence governing elapsed legacy energy.
   * @param options.settlementOnly - Build an unsigned accounting snapshot that is not sent on the wire.
   * @returns Populated OCPP 2.0 MeterValue
   */
  public static buildTransactionMeterValue (
    chargingStation: ChargingStation,
    options: {
      connectorId: number
      context?: OCPP20ReadingContextEnumType
      energyNominalIntervalOverride?: number
      evseId?: number
      interval: number
      measurandsKey?: ConfigurationKeyType
      settlementOnly?: boolean
      timestamp?: Date
      transactionId: number | string
    }
  ): OCPP20MeterValue {
    const {
      connectorId,
      context,
      energyNominalIntervalOverride,
      evseId,
      interval,
      measurandsKey,
      settlementOnly = false,
      timestamp,
      transactionId,
    } = options
    const evseStatus = evseId != null ? chargingStation.getEvseStatus(evseId) : undefined
    const usesSharedEvseRegister =
      evseId != null &&
      evseId !== 0 &&
      isNotEmptyArray(evseStatus?.MeterValues) &&
      chargingStation.stationInfo?.meteringPerTransaction !== true
    const connectors = usesSharedEvseRegister
      ? [...evseStatus.connectors.entries()].sort(
          ([leftConnectorId], [rightConnectorId]) => leftConnectorId - rightConnectorId
        )
      : []
    const coherentSession = chargingStation.getCoherentSession(transactionId)
    const energyNominalInterval =
      energyNominalIntervalOverride ??
      getTransactionEnergyNominalInterval(chargingStation, interval)
    const meterValueTimestamp = timestamp ?? new Date()
    const previousSharedEnergyUpdate = evseStatus?.energyActiveImportRegisterLastUpdatedAt
    const sharedEnergyInterval = getSharedEnergyObservationInterval(
      connectors,
      previousSharedEnergyUpdate,
      meterValueTimestamp,
      interval
    )
    const hasCoherentTransaction = connectors.some(([, status]) => {
      return (
        canContributeToSharedObservation(status, context) &&
        status.transactionId != null &&
        chargingStation.getCoherentSession(status.transactionId) != null
      )
    })
    const isNewLegacySharedObservation =
      !hasCoherentTransaction &&
      (evseStatus?.energyActiveImportRegisterLastUpdatedAt == null ||
        meterValueTimestamp > evseStatus.energyActiveImportRegisterLastUpdatedAt)
    const sharedEnergyOwnerConnectorId = resolveSharedEnergyOwnerConnectorId(
      chargingStation,
      connectors,
      connectorId,
      context,
      coherentSession,
      hasCoherentTransaction,
      isNewLegacySharedObservation,
      usesSharedEvseRegister
    )
    let sharedEnergyRegisterWh = usesSharedEvseRegister
      ? connectors.reduce(
        (total, [, status]) => total + Math.max(0, status.energyActiveImportRegisterValue ?? 0),
        0
      )
      : undefined
    const observationInterval = energyNominalInterval ?? interval
    if (
      usesSharedEvseRegister &&
      connectorId === sharedEnergyOwnerConnectorId &&
      context !== OCPP20ReadingContextEnumType.TRANSACTION_BEGIN
    ) {
      const ownerTransactionId = connectors.find(
        ([candidateConnectorId]) => candidateConnectorId === sharedEnergyOwnerConnectorId
      )?.[1].transactionId
      const ownerSession =
        ownerTransactionId != null
          ? chargingStation.getCoherentSession(ownerTransactionId)
          : undefined
      buildLegacySharedEnergyObservation(
        chargingStation,
        connectors,
        evseId,
        context,
        meterValueTimestamp,
        energyNominalInterval,
        interval,
        measurandsKey,
        sharedEnergyRegisterWh,
        ownerSession
      )
      sharedEnergyRegisterWh = distributeCoherentPendingSharedEnergy(
        chargingStation,
        connectors,
        connectorId,
        evseId,
        context,
        observationInterval,
        ownerSession,
        sharedEnergyOwnerConnectorId,
        meterValueTimestamp,
        sharedEnergyRegisterWh
      )
    }
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    const sharedRegisterBeforeRequestedBuild = sharedEnergyRegisterWh
    const meterValue = buildMeterValue(chargingStation, {
      context,
      debug: false,
      identity: {
        connectorId,
        energyNominalInterval,
        ...(evseId != null && { evseId }),
        timestamp: meterValueTimestamp,
        ...(settlementOnly && { deferEnergyInterval: true, suppressSigning: true }),
        ...(usesSharedEvseRegister && {
          advanceEnergy: connectorId === sharedEnergyOwnerConnectorId,
          ...(connectorId === sharedEnergyOwnerConnectorId &&
            context !== OCPP20ReadingContextEnumType.TRANSACTION_BEGIN && {
            energyElapsedInterval: sharedEnergyInterval,
          }),
          energyRegisterWhOverride: sharedEnergyRegisterWh,
        }),
      },
      interval,
      measurandsKey,
      transactionId,
    })
    assertMeterValueBuilderResult(meterValue, OCPPVersion.VERSION_201)
    const sharedObservationEnergyWh = computeSharedObservationEnergyDelta(
      connectors,
      usesSharedEvseRegister,
      context,
      connectorId,
      sharedEnergyOwnerConnectorId,
      connectorStatus,
      meterValueTimestamp,
      sharedRegisterBeforeRequestedBuild
    )
    recordSharedObservationEnergy(
      chargingStation,
      connectors,
      connectorId,
      evseStatus,
      context,
      sharedObservationEnergyWh,
      sharedEnergyInterval,
      previousSharedEnergyUpdate,
      meterValueTimestamp,
      observationInterval,
      coherentSession
    )
    return meterValue
  }

  /**
   * Build meter values for the start of a transaction.
   * @param chargingStation - Target charging station
   * @param transactionId - Transaction identifier
   * @param connectorId - Resolved connector identifier
   * @param evseId - Resolved EVSE identifier
   * @returns Array of OCPP 2.0.1 meter values at transaction begin
   */
  static buildTransactionStartedMeterValues (
    chargingStation: ChargingStation,
    transactionId: number | string,
    connectorId?: number,
    evseId?: number
  ): OCPP20MeterValue[] {
    try {
      const resolvedConnectorId =
        connectorId ?? chargingStation.getConnectorIdByTransactionId(transactionId)
      const resolvedEvseId = evseId ?? chargingStation.getEvseIdByTransactionId(transactionId)
      if (resolvedConnectorId == null || resolvedEvseId == null) return []

      const timestamp = new Date()
      const sampledMeterValue = OCPP20ServiceUtils.buildTransactionMeterValue(chargingStation, {
        connectorId: resolvedConnectorId,
        context: OCPP20ReadingContextEnumType.TRANSACTION_BEGIN,
        evseId: resolvedEvseId,
        interval: 0,
        measurandsKey: buildConfigKey(
          OCPP20ComponentName.SampledDataCtrlr,
          OCPP20RequiredVariableName.TxStartedMeasurands
        ),
        timestamp,
        transactionId,
      })
      const alignedMeasurandsKey = buildConfigKey(
        OCPP20ComponentName.AlignedDataCtrlr,
        OCPP20RequiredVariableName.TxEndedMeasurands
      )
      const alignedMeterValue =
        getConfigurationKey(chargingStation, alignedMeasurandsKey)?.value != null ||
        isEndedIntervalRecoverySigningRequired(chargingStation)
          ? buildClockAlignedConnectorMeterValue(
            chargingStation,
            {
              advanceEnergy: false,
              commitState: false,
              connectorId: resolvedConnectorId,
              evseId: resolvedEvseId,
              timestamp,
              transactionId,
            },
            0,
            alignedMeasurandsKey,
            OCPP20ReadingContextEnumType.TRANSACTION_BEGIN
          )
          : undefined
      const sampledValue = [
        ...sampledMeterValue.sampledValue,
        ...(alignedMeterValue?.sampledValue ?? []),
      ]
      return isNotEmptyArray(sampledValue) ? [{ sampledValue, timestamp }] : []
    } catch (error) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.buildTransactionStartedMeterValues: ${getErrorMessage(error)}`
      )
      return []
    }
  }

  /**
   * Cancels unsent aligned MeterValues and every outstanding trigger reservation.
   * @param chargingStation - Target charging station.
   */
  public static cancelClockAlignedMeterValuesRequests (chargingStation: ChargingStation): void {
    const stationStates = OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.get(chargingStation)
    for (const [evseId, state] of stationStates ?? []) {
      if (state.pending != null) {
        const pending = state.pending
        delete state.pending
        settlePendingClockAlignedRequest(chargingStation, state, pending, true)
      }
      delete state.triggerReserved
      if (state.inFlight == null) stationStates?.delete(evseId)
    }
    if (stationStates != null && isEmpty(stationStates)) {
      OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.delete(chargingStation)
    }
    for (const { connectorStatus } of chargingStation.iterateConnectors(true)) {
      for (const queuedEvent of connectorStatus.transactionEventQueue ?? []) {
        OCPP20ServiceUtils.settleQueuedTransactionMeterValueDelivery(queuedEvent, false)
      }
    }
  }

  /**
   * Cancels transaction terminations that still own connectors at the shutdown deadline.
   * @param chargingStation - Station whose pending terminations must be released
   */
  public static cancelTransactionTerminations (chargingStation: ChargingStation): void {
    const cancellationError = new OCPPError(
      ErrorType.GENERIC_ERROR,
      `${chargingStation.logPrefix()} ${moduleName}.cancelTransactionTerminations: Charging station shutdown finalized before transaction termination settled`,
      OCPP20RequestCommand.TRANSACTION_EVENT
    )
    let queueStateChanged = false
    for (const operation of OCPP20ServiceUtils.stopTransactionOperationsByStation.get(
      chargingStation
    ) ?? []) {
      queueStateChanged = operation.cancel(cancellationError) || queueStateChanged
    }
    if (queueStateChanged) chargingStation.saveTransactionEventQueues()
  }

  /**
   * Clean up connector state after a transaction has ended.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier
   * @param connectorStatus - Connector status to reset
   * @param evseId - Optional EVSE identifier for EVSE-local connector ids
   * @param expectedTransactionId - Transaction that is allowed to own the connector cleanup
   * @returns Whether the expected transaction was finalized
   */
  public static async cleanupEndedTransaction (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    evseId?: number,
    expectedTransactionId?: string
  ): Promise<boolean> {
    if (
      expectedTransactionId != null &&
      connectorStatus.transactionId?.toString() !== expectedTransactionId
    ) {
      return false
    }
    if (
      connectorStatus.transactionStarted !== true &&
      connectorStatus.transactionPending !== true &&
      connectorStatus.transactionStarting !== true &&
      connectorStatus.transactionEnding !== true
    ) {
      return false
    }
    const txId = connectorStatus.transactionId
    const saveTerminalState = (): void => {
      try {
        chargingStation.saveTransactionEventQueues()
      } catch (error: unknown) {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.cleanupEndedTransaction: Failed to persist terminal transaction state:`,
          error
        )
      }
    }
    const postTransactionDelay = chargingStation.stationInfo?.postTransactionDelay ?? 0
    try {
      OCPP20ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId, evseId)
      resetConnectorStatus(connectorStatus)
      chargingStation.destroyCoherentSession(txId)
      // Persist an unlocked terminal state: the in-memory lock only represents
      // this process' unplug-delay timer and cannot be resumed after a restart.
      connectorStatus.locked = false
      const lifecycleAbortSignal = (chargingStation as { lifecycleAbortSignal?: AbortSignal })
        .lifecycleAbortSignal
      if (postTransactionDelay > 0 && !chargingStation.isStopping()) {
        connectorStatus.postTransactionDelayTransactionId = txId
        saveTerminalState()
        // The connector remains occupied during the configured unplug delay.
        connectorStatus.locked = true
        await OCPP20ServiceUtils.awaitPostTransactionDelay(
          postTransactionDelay,
          lifecycleAbortSignal
        )
      }
      if (
        connectorStatus.postTransactionDelayTransactionId != null &&
        connectorStatus.postTransactionDelayTransactionId !== txId
      ) {
        return true
      }
      if (connectorStatus.postTransactionDelayTransactionId === txId) {
        delete connectorStatus.postTransactionDelayTransactionId
      }
      if (
        OCPP20ServiceUtils.isConnectorRetransactedOrReplaced(
          chargingStation,
          connectorId,
          evseId,
          connectorStatus
        )
      ) {
        return true
      }
      connectorStatus.locked = false
      if (
        !chargingStation.started ||
        chargingStation.isStopping() ||
        lifecycleAbortSignal?.aborted === true
      ) {
        OCPP20ServiceUtils.setConnectorStatusFromAvailability(chargingStation, connectorStatus)
        return true
      }
      sendPostTransactionStatus(chargingStation, connectorId, evseId, {
        responseTimeoutMs: OCPP20ServiceUtils.readVariableAsIntervalMs(
          chargingStation,
          OCPP20ComponentName.OCPPCommCtrlr,
          OCPP20RequiredVariableName.MessageTimeout,
          Constants.DEFAULT_MESSAGE_TIMEOUT_SECONDS
        ),
        waitForResponse: false,
      }).catch((error: unknown) => {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.cleanupEndedTransaction: Failed to send post-transaction status:`,
          error
        )
      })
      return true
    } finally {
      OCPP20ServiceUtils.resetConnectorStatusIfTransactionOwnershipHolds(
        chargingStation,
        connectorStatus,
        txId
      )
      saveTerminalState()
    }
  }

  /**
   * OCPP 2.0.1 §8.1-§8.3 RetryBackOff reconnection delay computation.
   * @param chargingStation - Target charging station
   * @param retryCount - Current websocket connection retry count
   * @returns Reconnect delay in milliseconds
   */
  public static computeReconnectDelay (
    chargingStation: ChargingStation,
    retryCount: number
  ): number {
    const waitMinimum = OCPP20ServiceUtils.readVariableAsInteger(
      chargingStation,
      OCPP20ComponentName.OCPPCommCtrlr,
      OCPP20OptionalVariableName.RetryBackOffWaitMinimum,
      OCPP20Constants.DEFAULT_RETRY_BACKOFF_WAIT_MINIMUM_SECONDS
    )
    const randomRange = OCPP20ServiceUtils.readVariableAsInteger(
      chargingStation,
      OCPP20ComponentName.OCPPCommCtrlr,
      OCPP20OptionalVariableName.RetryBackOffRandomRange,
      OCPP20Constants.DEFAULT_RETRY_BACKOFF_RANDOM_RANGE_SECONDS
    )
    const repeatTimes = OCPP20ServiceUtils.readVariableAsInteger(
      chargingStation,
      OCPP20ComponentName.OCPPCommCtrlr,
      OCPP20OptionalVariableName.RetryBackOffRepeatTimes,
      OCPP20Constants.DEFAULT_RETRY_BACKOFF_REPEAT_TIMES
    )
    return computeExponentialBackOffDelay({
      baseDelayMs: secondsToMilliseconds(waitMinimum),
      jitterMs: secondsToMilliseconds(randomRange),
      maxRetries: repeatTimes,
      retryNumber: Math.max(0, retryCount - 1),
    })
  }

  /**
   * OCPP 2.0.1 Incoming Request Service validator configurations
   * @returns Array of validator configuration tuples
   */
  public static readonly createIncomingRequestPayloadConfigs = (): [
    OCPP20IncomingRequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP20ServiceUtils.incomingRequestSchemaNames, 'Request.json')

  /**
   * Configuration for OCPP 2.0.1 Incoming Request Response validators
   * @returns Array of validator configuration tuples
   */
  public static readonly createIncomingRequestResponsePayloadConfigs = (): [
    OCPP20IncomingRequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP20ServiceUtils.incomingRequestSchemaNames, 'Response.json')

  /**
   * Factory options for OCPP 2.0.1 payload validators
   * @param moduleName - Name of the OCPP module
   * @param methodName - Name of the method/command
   * @returns Factory options object for OCPP 2.0.1 validators
   */
  public static readonly createPayloadOptions = (moduleName: string, methodName: string) =>
    PayloadValidatorOptions(
      OCPPVersion.VERSION_201,
      `${OCPP_SCHEMA_SUBDIR}/2.0`,
      moduleName,
      methodName
    )

  /**
   * OCPP 2.0.1 Request Service validator configurations
   * @returns Array of validator configuration tuples
   */
  public static readonly createRequestPayloadConfigs = (): [
    OCPP20RequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP20ServiceUtils.outgoingRequestSchemaNames, 'Request.json')

  /**
   * OCPP 2.0.1 Response Service validator configurations
   * @returns Array of validator configuration tuples
   */
  public static readonly createResponsePayloadConfigs = (): [
    OCPP20RequestCommand,
    { schemaPath: string }
  ][] => createPayloadConfigs(OCPP20ServiceUtils.outgoingRequestSchemaNames, 'Response.json')

  /**
   * One tick of the station-scoped clock-aligned MeterValues sweep (#2011
   * Category 2F, J01.FR.14/J01.FR.20/J01.FR.21/J01.FR.22). Called by the
   * station-level aligned timer; every gate is re-read per tick so
   * configuration changes take effect without re-arming:
   * - `AlignedDataCtrlr.Interval <= 0` disables transmission (spec §2.2). Read
   *   raw (not via {@link OCPP20ServiceUtils.getAlignedDataInterval}) because
   *   `readVariableAsIntervalMs` clamps non-positive values to the default.
   * - `AlignedDataCtrlr.Enabled=false` (the default) disables the feature.
   * - The station-scoped `SendDuringIdle=true` suppresses the whole sweep
   *   while any transaction is ongoing (J01.FR.20).
   * EVSEs without a transaction get one aggregated `MeterValuesRequest` with
   * ReadingContext Sample.Clock while online. Each active connector reports
   * its sample in `TransactionEvent(Updated, MeterValueClock)` and queues it
   * while offline so transaction identity and sequence state remain attached.
   * @param chargingStation - Target charging station
   * @param timestamp - UTC slot timestamp shared by every message in this sweep
   */
  public static async emitClockAlignedMeterValues (
    chargingStation: ChargingStation,
    timestamp = new Date()
  ): Promise<void> {
    const context = OCPP20ServiceUtils.readClockAlignedMeterValuesSweepContext(
      chargingStation,
      timestamp
    )
    if (context == null) {
      return
    }
    const evses = [...chargingStation.iterateEvses()].sort(
      ({ evseId: left }, { evseId: right }) => {
        if (left === 0) return 1
        if (right === 0) return -1
        return left - right
      }
    )
    for (const { evseId, evseStatus } of evses) {
      OCPP20ServiceUtils.emitClockAlignedMeterValuesForEvse(context, evseId, evseStatus)
    }
    await Promise.all(
      context.pendingRequests
        .toSorted(({ evseId: left }, { evseId: right }) => left - right)
        .map(({ send }) => send())
    )
  }

  /**
   * Enforce ItemsPerMessage and BytesPerMessage limits on request data.
   * @param chargingStation - Charging station providing log prefix
   * @param chargingStation.logPrefix - Log prefix function
   * @param options - Limit configuration.
   * @param options.moduleName - Module name for logging context
   * @param options.context - Method name for logging context
   * @param options.data - Array of variable data items to validate
   * @param options.itemsLimit - Maximum allowed items per message (0 = unlimited)
   * @param options.bytesLimit - Maximum allowed bytes per message (0 = unlimited)
   * @param options.buildRejected - Factory function to build rejection results
   * @param options.logger - Logger instance for debug output
   * @param options.logger.debug - Debug logging function
   * @returns Object indicating whether data was rejected and the rejection results
   */
  public static enforceMessageLimits<
    T extends { attributeType?: unknown; component: unknown; variable: unknown },
    R
  >(
    chargingStation: { logPrefix: () => string },
    options: {
      buildRejected: (item: T, reason: RejectionReason) => R
      bytesLimit: number
      context: string
      data: T[]
      itemsLimit: number
      logger: { debug: (...args: unknown[]) => void }
      moduleName: string
    }
  ): { rejected: boolean; results: R[] } {
    const { buildRejected, bytesLimit, context, data, itemsLimit, logger, moduleName } = options
    if (itemsLimit > 0 && data.length > itemsLimit) {
      const results = data.map(d =>
        buildRejected(d, {
          additionalInfo: `ItemsPerMessage limit ${itemsLimit.toString()} exceeded (${data.length.toString()} requested)`,
          reasonCode: ReasonCodeEnumType.TooManyElements,
        })
      )
      logger.debug(
        `${chargingStation.logPrefix()} ${moduleName}.${context}: Rejected all variables due to ItemsPerMessage limit (${itemsLimit.toString()})`
      )
      return { rejected: true, results }
    }
    if (bytesLimit > 0) {
      const estimatedSize = Buffer.byteLength(JSON.stringify(data), 'utf8')
      if (estimatedSize > bytesLimit) {
        const results = data.map(d =>
          buildRejected(d, {
            additionalInfo: `BytesPerMessage limit ${bytesLimit.toString()} exceeded (estimated ${estimatedSize.toString()} bytes)`,
            reasonCode: ReasonCodeEnumType.TooLargeElement,
          })
        )
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.${context}: Rejected all variables due to BytesPerMessage limit (${bytesLimit.toString()})`
        )
        return { rejected: true, results }
      }
    }
    return { rejected: false, results: [] }
  }

  /**
   * Enforce BytesPerMessage limit after results have been computed.
   * @param chargingStation - Charging station providing log prefix
   * @param chargingStation.logPrefix - Log prefix function
   * @param options - Limit configuration.
   * @param options.moduleName - Module name for logging context
   * @param options.context - Method name for logging context
   * @param options.originalData - Original variable data items
   * @param options.currentResults - Computed results to check against byte limit
   * @param options.bytesLimit - Maximum allowed bytes per message (0 = unlimited)
   * @param options.buildRejected - Factory function to build rejection results
   * @param options.logger - Logger instance for debug output
   * @param options.logger.debug - Debug logging function
   * @returns Original results if within limit, or rejection results if exceeded
   */
  public static enforcePostCalculationBytesLimit<
    T extends { attributeType?: unknown; component: unknown; variable: unknown },
    R
  >(
    chargingStation: { logPrefix: () => string },
    options: {
      buildRejected: (item: T, reason: RejectionReason) => R
      bytesLimit: number
      context: string
      currentResults: R[]
      logger: { debug: (...args: unknown[]) => void }
      moduleName: string
      originalData: T[]
    }
  ): R[] {
    const { buildRejected, bytesLimit, context, currentResults, logger, moduleName, originalData } =
      options
    if (bytesLimit > 0) {
      try {
        const actualSize = Buffer.byteLength(JSON.stringify(currentResults), 'utf8')
        if (actualSize > bytesLimit) {
          const results = originalData.map(d =>
            buildRejected(d, {
              additionalInfo: `BytesPerMessage limit ${bytesLimit.toString()} exceeded (actual ${actualSize.toString()} bytes)`,
              reasonCode: ReasonCodeEnumType.TooLargeElement,
            })
          )
          logger.debug(
            `${chargingStation.logPrefix()} ${moduleName}.${context}: Rejected all variables due to BytesPerMessage limit post calculation (${bytesLimit.toString()})`
          )
          return results
        }
      } catch (error) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.${context}: BytesPerMessage limit calculation failed`,
          error
        )
      }
    }
    return currentResults
  }

  /**
   * Retrieve the AlignedDataCtrlr interval in milliseconds.
   * @param chargingStation - Target charging station
   * @returns Aligned data interval in milliseconds
   */
  public static getAlignedDataInterval (chargingStation: ChargingStation): number {
    return OCPP20ServiceUtils.readVariableAsIntervalMs(
      chargingStation,
      OCPP20ComponentName.AlignedDataCtrlr,
      OCPP20RequiredVariableName.AlignedDataInterval,
      Constants.DEFAULT_ALIGNED_DATA_INTERVAL_SECONDS
    )
  }

  /**
   * Retrieve the OCPPCommCtrlr MessageTimeout in milliseconds.
   * @param chargingStation - Target charging station
   * @returns General OCPP response timeout in milliseconds
   */
  public static getMessageTimeout (chargingStation: ChargingStation): number {
    return OCPP20ServiceUtils.readVariableAsIntervalMs(
      chargingStation,
      OCPP20ComponentName.OCPPCommCtrlr,
      OCPP20RequiredVariableName.MessageTimeout,
      Constants.DEFAULT_MESSAGE_TIMEOUT_SECONDS,
      'Default'
    )
  }

  public static getReplayedTransactionEventOwner (
    request: OCPP20TransactionEventRequest
  ): undefined | { connectorId: number; evseId: number } {
    return OCPP20ServiceUtils.replayedTransactionEventOwners.get(request)
  }

  public static getTransactionEnergyMeteringConfiguration (chargingStation: ChargingStation):
    | undefined
    | {
      context: OCPP20ReadingContextEnumType
      interval: number
      measurandsKey: ConfigurationKeyType
    } {
    const txUpdatedMeasurandsKey = buildConfigKey(
      OCPP20ComponentName.SampledDataCtrlr,
      OCPP20RequiredVariableName.TxUpdatedMeasurands
    )
    const txUpdatedInterval = OCPP20ServiceUtils.getTxUpdatedInterval(chargingStation)
    if (
      txUpdatedInterval > 0 &&
      hasConfiguredEnergyMeasurand(chargingStation, txUpdatedMeasurandsKey)
    ) {
      return {
        context: OCPP20ReadingContextEnumType.SAMPLE_PERIODIC,
        interval: txUpdatedInterval,
        measurandsKey: txUpdatedMeasurandsKey,
      }
    }
    const txEndedMeasurandsKey = buildConfigKey(
      OCPP20ComponentName.SampledDataCtrlr,
      OCPP20RequiredVariableName.TxEndedMeasurands
    )
    const txEndedInterval = OCPP20ServiceUtils.getTxEndedInterval(chargingStation)
    if (
      txEndedInterval > 0 &&
      hasConfiguredEnergyMeasurand(chargingStation, txEndedMeasurandsKey)
    ) {
      return {
        context: OCPP20ReadingContextEnumType.TRANSACTION_END,
        interval: txEndedInterval,
        measurandsKey: txEndedMeasurandsKey,
      }
    }
    const alignedInterval = getEnabledAlignedEnergyInterval(chargingStation)
    if (alignedInterval == null) return undefined
    return {
      context: OCPP20ReadingContextEnumType.SAMPLE_CLOCK,
      interval: alignedInterval,
      measurandsKey: buildConfigKey(
        OCPP20ComponentName.AlignedDataCtrlr,
        OCPP20RequiredVariableName.Measurands
      ),
    }
  }

  public static getTransactionEnergyNominalInterval (
    chargingStation: ChargingStation,
    fallbackInterval = 0,
    overrides?: { txEndedInterval?: number; txUpdatedInterval?: number }
  ): number | undefined {
    return getTransactionEnergyNominalInterval(chargingStation, fallbackInterval, overrides)
  }

  /**
   * Retrieve the SampledDataCtrlr TxEndedInterval in milliseconds.
   * @param chargingStation - Target charging station
   * @returns Transaction ended meter values interval in milliseconds
   */
  public static getTxEndedInterval (chargingStation: ChargingStation): number {
    return OCPP20ServiceUtils.readVariableAsIntervalMs(
      chargingStation,
      OCPP20ComponentName.SampledDataCtrlr,
      OCPP20RequiredVariableName.TxEndedInterval,
      0
    )
  }

  /**
   * Retrieve the SampledDataCtrlr TxUpdatedInterval in milliseconds.
   * @param chargingStation - Target charging station
   * @returns Transaction updated meter values interval in milliseconds
   */
  public static getTxUpdatedInterval (chargingStation: ChargingStation): number {
    return OCPP20ServiceUtils.readVariableAsIntervalMs(
      chargingStation,
      OCPP20ComponentName.SampledDataCtrlr,
      OCPP20RequiredVariableName.TxUpdatedInterval,
      Constants.DEFAULT_TX_UPDATED_INTERVAL_SECONDS
    )
  }

  /**
   * Checks whether direct TransactionEvent delivery is pending for a connector.
   * @param connectorStatus - Connector whose direct deliveries are queried
   * @param transactionId - Optional transaction identifier to scope the query
   * @returns Whether at least one matching direct delivery is pending
   */
  public static hasPendingTransactionEventDelivery (
    connectorStatus: ConnectorStatus,
    transactionId?: string
  ): boolean {
    const counts = OCPP20ServiceUtils.pendingTransactionEventDeliveryCounts.get(connectorStatus)
    if (transactionId == null) return counts != null && !isEmpty(counts)
    return (counts?.get(transactionId) ?? 0) > 0
  }

  /**
   * Returns whether autonomous clock-aligned data generation is enabled.
   * @param chargingStation - Target charging station
   * @returns Whether clock-aligned data generation is enabled
   */
  public static isAlignedDataEnabled (chargingStation: ChargingStation): boolean {
    return OCPP20ServiceUtils.readVariableAsBoolean(
      chargingStation,
      OCPP20ComponentName.AlignedDataCtrlr,
      OCPP20RequiredVariableName.Enabled,
      false
    )
  }

  /**
   * Resolves `AlignedDataCtrlr.SendDuringIdle`, optionally for one EVSE.
   * EVSE-scoped values fall back to the station-wide value when absent.
   * @param chargingStation - Target charging station
   * @param evseId - Optional EVSE scope
   * @returns The SendDuringIdle variable value
   */
  public static isAlignedDataSendDuringIdleEnabled (
    chargingStation: ChargingStation,
    evseId?: number
  ): boolean {
    return OCPP20ServiceUtils.readVariableAsBoolean(
      chargingStation,
      OCPP20ComponentName.AlignedDataCtrlr,
      OCPP20OptionalVariableName.SendDuringIdle,
      false,
      evseId
    )
  }

  /**
   * Check whether the queue replay owner is currently delivering a request.
   * @param request - TransactionEvent request handled by the response service
   * @returns Whether queue replay owns response cleanup for this request
   */
  public static isReplayedTransactionEventRequest (request: OCPP20TransactionEventRequest): boolean {
    return OCPP20ServiceUtils.replayedTransactionEventRequests.has(request)
  }

  /**
   * Stops transaction meter timers before station shutdown while retaining
   * enough state to re-arm them after a non-terminal restart.
   * @param chargingStation - Target charging station
   */
  public static pauseTransactionMeterValues (chargingStation: ChargingStation): void {
    if (
      chargingStation.stationInfo?.ocppVersion !== OCPPVersion.VERSION_20 &&
      chargingStation.stationInfo?.ocppVersion !== OCPPVersion.VERSION_201
    ) {
      return
    }
    for (const { connectorId, connectorStatus, evseId } of chargingStation.iterateConnectors()) {
      OCPP20ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId, evseId)
      OCPP20ServiceUtils.stopEndedMeterValues(chargingStation, connectorId, evseId)
      if (hasOngoingTransaction(connectorStatus)) connectorStatus.transactionRestored = true
    }
  }

  public static readAlignedDataIntervalSeconds (
    chargingStation: ChargingStation
  ): number | undefined {
    const value =
      OCPP20ServiceUtils.readVariableValue(
        chargingStation,
        OCPP20ComponentName.AlignedDataCtrlr,
        OCPP20RequiredVariableName.AlignedDataInterval
      ) ?? Constants.DEFAULT_ALIGNED_DATA_INTERVAL_SECONDS.toString()
    if (!/^\d+$/.test(value)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.readAlignedDataIntervalSeconds: Invalid integer '${value}' for AlignedDataCtrlr.Interval`
      )
      return
    }
    const intervalSeconds = Number(value)
    if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds > Constants.SECONDS_PER_DAY) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.readAlignedDataIntervalSeconds: Out-of-range value '${value}' for AlignedDataCtrlr.Interval`
      )
      return
    }
    return intervalSeconds
  }

  /**
   * Read ItemsPerMessage and BytesPerMessage configuration limits
   * Extracts configuration-reading logic shared between handleRequestGetVariables
   * and handleRequestSetVariables to eliminate DRY violations.
   * @param chargingStation - The charging station instance
   * @returns Object with itemsLimit and bytesLimit (both fallback to 0 if not configured or invalid)
   */
  public static readMessageLimits (chargingStation: ChargingStation): {
    bytesLimit: number
    itemsLimit: number
  } {
    let itemsLimit = 0
    let bytesLimit = 0
    try {
      const itemsCfg = getConfigurationKey(
        chargingStation,
        buildConfigKey(
          OCPP20ComponentName.DeviceDataCtrlr,
          OCPP20RequiredVariableName.ItemsPerMessage
        )
      )?.value
      const bytesCfg = getConfigurationKey(
        chargingStation,
        buildConfigKey(
          OCPP20ComponentName.DeviceDataCtrlr,
          OCPP20RequiredVariableName.BytesPerMessage
        )
      )?.value
      if (itemsCfg && /^\d+$/.test(itemsCfg)) {
        itemsLimit = convertToIntOrNaN(itemsCfg)
      }
      if (bytesCfg && /^\d+$/.test(bytesCfg)) {
        bytesLimit = convertToIntOrNaN(bytesCfg)
      }
    } catch (error) {
      logger.debug(
        `${chargingStation.logPrefix()} readMessageLimits: error reading message limits:`,
        error
      )
    }
    return { bytesLimit, itemsLimit }
  }

  public static readVariableAsBoolean (
    chargingStation: ChargingStation,
    componentName: string,
    variableName: string,
    defaultValue: boolean,
    evseId?: number
  ): boolean {
    const value = OCPP20ServiceUtils.readVariableValue(
      chargingStation,
      componentName,
      variableName,
      undefined,
      evseId
    )
    return value != null ? convertToBoolean(value) : defaultValue
  }

  public static readVariableAsInteger (
    chargingStation: ChargingStation,
    componentName: string,
    variableName: string,
    defaultValue: number,
    componentInstance?: string
  ): number {
    const value = OCPP20ServiceUtils.readVariableValue(
      chargingStation,
      componentName,
      variableName,
      componentInstance
    )
    if (value != null) {
      try {
        return convertToInt(value)
      } catch {
        logger.warn(
          `${moduleName}.readVariableAsInteger: Cannot convert '${value}' to integer for ${buildConfigKey(componentName, variableName)}, using default ${defaultValue.toString()}`
        )
        return defaultValue
      }
    }
    return defaultValue
  }

  public static readVariableAsString (
    chargingStation: ChargingStation,
    componentName: string,
    variableName: string,
    defaultValue = ''
  ): string {
    return (
      OCPP20ServiceUtils.readVariableValue(chargingStation, componentName, variableName) ??
      defaultValue
    )
  }

  public static readVariableValue (
    chargingStation: ChargingStation,
    componentName: string,
    variableName: string,
    componentInstance?: string,
    evseId?: number
  ): string | undefined {
    const variableManager = OCPP20VariableManager.getInstance()
    const results = variableManager.getVariables(chargingStation, [
      {
        component: {
          name: componentName,
          ...(componentInstance != null && { instance: componentInstance }),
          ...(evseId != null && { evse: { id: evseId } }),
        },
        variable: { name: variableName },
      },
    ])
    if (
      isNotEmptyArray<OCPP20GetVariableResultType>(results) &&
      results[0].attributeValue != null
    ) {
      return results[0].attributeValue
    }
    return undefined
  }

  /**
   * Releases an accepted TriggerMessage reservation that will not be emitted.
   * @param chargingStation - Target charging station.
   * @param evseIds - EVSE identifiers whose trigger reservations are released.
   */
  public static releaseTriggeredMeterValuesRequests (
    chargingStation: ChargingStation,
    evseIds: readonly number[]
  ): void {
    const stationStates = OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.get(chargingStation)
    if (stationStates == null) return
    for (const evseId of new Set(evseIds)) {
      const state = stationStates.get(evseId)
      if (state == null) continue
      delete state.triggerReserved
      if (state.inFlight == null && state.pending == null) stationStates.delete(evseId)
    }
    if (isEmpty(stationStates)) {
      OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.delete(chargingStation)
    }
  }

  /**
   * Deauthorize an active transaction per OCPP 2.0.1 E05 requirements.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier with the active transaction
   * @param evseId - Optional EVSE identifier
   * @returns Promise resolving to the TransactionEvent response
   */
  public static async requestDeauthorizeTransaction (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId?: number
  ): Promise<OCPP20TransactionEventResponse> {
    const { connectorStatus, transactionId } = OCPP20ServiceUtils.resolveActiveTransaction(
      chargingStation,
      connectorId,
      evseId
    )

    const stopTxOnInvalidId = OCPP20ServiceUtils.readVariableAsBoolean(
      chargingStation,
      OCPP20ComponentName.TxCtrlr,
      OCPP20RequiredVariableName.StopTxOnInvalidId,
      true
    )

    if (!stopTxOnInvalidId) {
      await this.sendTransactionEvent(chargingStation, {
        connectorId,
        eventOptions: { evseId },
        eventType: OCPP20TransactionEventEnumType.Updated,
        transactionId,
        triggerReason: OCPP20TriggerReasonEnumType.Deauthorized,
      })
      return { idTokenInfo: undefined }
    }

    const maxEnergyOnInvalidId = OCPP20ServiceUtils.readVariableAsInteger(
      chargingStation,
      OCPP20ComponentName.TxCtrlr,
      OCPP20OptionalVariableName.MaxEnergyOnInvalidId,
      0
    )

    if (maxEnergyOnInvalidId > 0) {
      // E05.FR.03: continue charging up to MaxEnergyOnInvalidId Wh before terminating
      connectorStatus.transactionDeauthorized = true
      connectorStatus.transactionDeauthorizedEnergyWh =
        connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0

      await this.sendTransactionEvent(chargingStation, {
        connectorId,
        eventOptions: { evseId },
        eventType: OCPP20TransactionEventEnumType.Updated,
        transactionId,
        triggerReason: OCPP20TriggerReasonEnumType.Deauthorized,
      })

      return { idTokenInfo: undefined }
    }

    await this.sendTransactionEvent(chargingStation, {
      connectorId,
      eventOptions: {
        chargingState: OCPP20ChargingStateEnumType.SuspendedEVSE,
        evseId,
      },
      eventType: OCPP20TransactionEventEnumType.Updated,
      transactionId,
      triggerReason: OCPP20TriggerReasonEnumType.Deauthorized,
    })

    return this.requestStopTransaction(
      chargingStation,
      connectorId,
      evseId,
      OCPP20TriggerReasonEnumType.Deauthorized,
      OCPP20ReasonEnumType.DeAuthorized,
      transactionId
    )
  }

  /**
   * Stop an active transaction by sending a TransactionEvent(Ended).
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier with the active transaction
   * @param evseId - Optional EVSE identifier
   * @param triggerReason - Trigger reason for the stop event
   * @param stoppedReason - Reason the transaction was stopped
   * @param expectedTransactionId - Optional transaction identity required by the caller
   * @returns Promise resolving to the TransactionEvent response
   */
  public static requestStopTransaction (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId?: number,
    triggerReason: OCPP20TriggerReasonEnumType = OCPP20TriggerReasonEnumType.RemoteStop,
    stoppedReason: OCPP20ReasonEnumType = OCPP20ReasonEnumType.Remote,
    expectedTransactionId?: string
  ): Promise<OCPP20TransactionEventResponse> {
    let connectorStatus: ConnectorStatus | undefined
    try {
      connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    } catch (error) {
      return Promise.reject(ensureError(error))
    }
    const requestedTransactionId =
      expectedTransactionId ?? connectorStatus?.transactionId?.toString()
    const activeStopTransaction =
      connectorStatus != null
        ? OCPP20ServiceUtils.stopTransactionOperations.get(connectorStatus)
        : undefined
    if (activeStopTransaction != null) {
      if (
        activeStopTransaction.transactionId === requestedTransactionId ||
        (expectedTransactionId == null &&
          connectorStatus?.transactionEnding === true &&
          requestedTransactionId == null)
      ) {
        return activeStopTransaction.promise
      }
      return Promise.reject(
        new OCPPError(
          ErrorType.GENERIC_ERROR,
          `${chargingStation.logPrefix()} ${moduleName}.requestStopTransaction: Stop transaction ${activeStopTransaction.transactionId} is still in progress on connector ${connectorId.toString()}; cannot stop replacement transaction ${requestedTransactionId ?? 'unknown'}`,
          OCPP20RequestCommand.TRANSACTION_EVENT
        )
      )
    }

    let activeTransaction: { connectorStatus: ConnectorStatus; transactionId: string }
    try {
      activeTransaction = OCPP20ServiceUtils.resolveActiveTransaction(
        chargingStation,
        connectorId,
        evseId
      )
    } catch (error) {
      return Promise.reject(ensureError(error))
    }
    if (
      expectedTransactionId != null &&
      activeTransaction.transactionId !== expectedTransactionId
    ) {
      return Promise.reject(
        new OCPPError(
          ErrorType.GENERIC_ERROR,
          `${chargingStation.logPrefix()} ${moduleName}.requestStopTransaction: Expected transaction ${expectedTransactionId} does not match active transaction ${activeTransaction.transactionId} on connector ${connectorId.toString()}`,
          OCPP20RequestCommand.TRANSACTION_EVENT
        )
      )
    }

    const { promise, reject, resolve } = Promise.withResolvers<OCPP20TransactionEventResponse>()
    const cancellationController = new AbortController()
    const transactionEndingAtEntry = activeTransaction.connectorStatus.transactionEnding
    const cancel = (error: OCPPError): boolean => {
      if (
        OCPP20ServiceUtils.stopTransactionOperations.get(activeTransaction.connectorStatus) !==
        operation
      ) {
        return false
      }
      cancellationController.abort()
      OCPP20ServiceUtils.stopTransactionOperations.delete(activeTransaction.connectorStatus)
      const queueStateChanged = OCPP20ServiceUtils.restoreTransactionStateAfterCancel(
        chargingStation,
        connectorId,
        evseId,
        activeTransaction,
        operation,
        transactionEndingAtEntry
      )
      reject(error)
      return queueStateChanged
    }
    const operation: StopTransactionOperation = {
      cancel,
      cancellationController,
      promise,
      transactionId: activeTransaction.transactionId,
    }
    OCPP20ServiceUtils.stopTransactionOperations.set(activeTransaction.connectorStatus, operation)
    let stationOperations =
      OCPP20ServiceUtils.stopTransactionOperationsByStation.get(chargingStation)
    if (stationOperations == null) {
      stationOperations = new Set<StopTransactionOperation>()
      OCPP20ServiceUtils.stopTransactionOperationsByStation.set(chargingStation, stationOperations)
    }
    stationOperations.add(operation)
    OCPP20ServiceUtils.terminateTransaction(chargingStation, {
      connectorId,
      connectorStatus: activeTransaction.connectorStatus,
      evseId,
      operation,
      stoppedReason,
      transactionId: activeTransaction.transactionId,
      triggerReason,
    })
      .then(resolve)
      .catch((error: unknown) => {
        reject(ensureError(error))
      })
    promise
      .finally(() => {
        if (
          OCPP20ServiceUtils.stopTransactionOperations.get(activeTransaction.connectorStatus) ===
          operation
        ) {
          OCPP20ServiceUtils.stopTransactionOperations.delete(activeTransaction.connectorStatus)
        }
        stationOperations.delete(operation)
        if (isEmpty(stationOperations)) {
          OCPP20ServiceUtils.stopTransactionOperationsByStation.delete(chargingStation)
        }
      })
      .catch(() => undefined)
    return promise
  }

  /**
   * Atomically reserves one triggered MeterValues slot for every target EVSE.
   * Existing unsigned in-flight delivery may continue, but any exact in-flight
   * delivery, pending request, or prior trigger reservation rejects the complete batch.
   * @param chargingStation - Target charging station
   * @param evseIds - Complete TriggerMessage target set
   * @returns Whether every target EVSE was reserved
   */
  public static reserveTriggeredMeterValuesRequests (
    chargingStation: ChargingStation,
    evseIds: readonly number[]
  ): boolean {
    const targetEvseIds = [...new Set(evseIds)]
    let stationStates = OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.get(chargingStation)
    if (
      stationStates != null &&
      targetEvseIds.some(evseId => {
        const state = stationStates?.get(evseId)
        return (
          state?.inFlightRequiresExactDelivery === true ||
          state?.pending != null ||
          state?.triggerReserved === true
        )
      })
    ) {
      return false
    }
    stationStates ??= new Map<number, ClockAlignedMeterValuesSendState>()
    OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.set(chargingStation, stationStates)
    for (const evseId of targetEvseIds) {
      const state = stationStates.get(evseId) ?? {}
      state.triggerReserved = true
      stationStates.set(evseId, state)
    }
    return true
  }

  /**
   * Reserves an exact transaction-delivery position before accepting a TriggerMessage request.
   * Later transaction work waits behind the reservation until it is run or released.
   * @param chargingStation - Target charging station.
   * @param connectorId - Connector owning the transaction.
   * @param evseId - EVSE owning the connector.
   * @param transactionId - Exact transaction identity being reserved.
   * @returns A single-use reservation, or undefined when the target is no longer available.
   */
  public static reserveTriggeredTransactionEventDelivery (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId: number,
    transactionId: string
  ): TriggeredTransactionEventDeliveryReservation | undefined {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (
      connectorStatus?.transactionStarted !== true ||
      connectorStatus.transactionPending === true ||
      connectorStatus.transactionRestored === true ||
      isTransactionEnding(connectorStatus) ||
      connectorStatus.transactionId?.toString() !== transactionId
    ) {
      return
    }
    let transactionIds =
      OCPP20ServiceUtils.triggeredTransactionEventReservations.get(connectorStatus)
    if (transactionIds?.has(transactionId) === true) return
    transactionIds ??= new Set<string>()
    transactionIds.add(transactionId)
    OCPP20ServiceUtils.triggeredTransactionEventReservations.set(connectorStatus, transactionIds)

    const previous = OCPP20ServiceUtils.transactionEventSendChains.get(connectorStatus)
    const gate = Promise.withResolvers<undefined>()
    const reservationBarrier = (async (): Promise<void> => {
      if (previous != null) await previous.catch(() => undefined)
      await gate.promise
    })()
    OCPP20ServiceUtils.transactionEventSendChains.set(connectorStatus, reservationBarrier)
    reservationBarrier
      .then(() => {
        if (
          OCPP20ServiceUtils.transactionEventSendChains.get(connectorStatus) === reservationBarrier
        ) {
          OCPP20ServiceUtils.transactionEventSendChains.delete(connectorStatus)
        }
        return undefined
      })
      .catch(() => undefined)

    let claimed = false
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      transactionIds.delete(transactionId)
      if (isEmpty(transactionIds)) {
        OCPP20ServiceUtils.triggeredTransactionEventReservations.delete(connectorStatus)
      }
      gate.resolve(undefined)
    }
    return {
      release: () => {
        if (!claimed) release()
      },
      run: async operation => {
        if (claimed || released) return
        claimed = true
        try {
          if (previous != null) await previous.catch(() => undefined)
          const currentStatus = chargingStation.getConnectorStatus(connectorId, evseId)
          if (
            currentStatus !== connectorStatus ||
            currentStatus.transactionStarted !== true ||
            currentStatus.transactionPending === true ||
            currentStatus.transactionRestored === true ||
            hasQueuedEndedEvent(currentStatus) ||
            currentStatus.transactionId?.toString() !== transactionId
          ) {
            return
          }
          await operation()
        } finally {
          release()
        }
      },
    }
  }

  /**
   * Resets all TransactionEvent-related state for a connector when starting a new transaction.
   * According to OCPP 2.0.1 Section 1.3.2.1, sequence numbers should start at 0 for new transactions.
   * This also resets the EVSE and IdToken sent flags per E01.FR.16 and E03.FR.01.
   * @param chargingStation - The charging station instance
   * @param connectorId - The connector ID for which to reset the transaction state
   * @param evseId - EVSE containing the connector when connector ids are EVSE-local
   */
  public static resetTransactionSequenceNumber (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId?: number
  ): void {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (connectorStatus != null) {
      connectorStatus.transactionSeqNo = undefined // Reset to undefined, will be set to 0 on first use
      connectorStatus.transactionEvseSent = undefined // E01.FR.16: EVSE must be sent in first event of new transaction
      connectorStatus.transactionIdTokenSent = undefined // E03.FR.01: IdToken must be sent in first event after authorization
      logger.debug(
        `${chargingStation.logPrefix()} OCPP20ServiceUtils.resetTransactionSequenceNumber: Reset transaction state for connector ${connectorId.toString()}`
      )
    }
  }

  /**
   * Re-arms transaction meter timers restored from persistent connector state.
   * The accounting baseline starts when the running process resumes, so process
   * downtime is not simulated as delivered energy.
   * @param chargingStation - Target charging station
   */
  public static resumeRestoredTransactionMeterValues (chargingStation: ChargingStation): void {
    const resumedAt = new Date()
    for (const { connectorId, connectorStatus, evseId } of chargingStation.iterateConnectors()) {
      if (
        connectorStatus.transactionRestored !== true ||
        connectorStatus.transactionStarted !== true ||
        !hasOngoingTransaction(connectorStatus)
      ) {
        continue
      }
      OCPP20ServiceUtils.resumeConnectorTransactionMeterValues(
        chargingStation,
        connectorId,
        connectorStatus,
        evseId,
        resumedAt
      )
    }
  }

  /**
   * Serializes non-transactional aligned MeterValues per EVSE. While a request
   * is stalled, only the latest later unsigned autonomous sampling boundary is
   * retained; additive interval energy from replaced boundaries is folded into
   * that request. Triggered and signed requests are never coalesced.
   * Replacement-only callers settle immediately so they do not accumulate
   * continuations on the long-lived drain promise.
   * @param chargingStation - Target charging station
   * @param options - Aligned-request knobs
   * @param options.evseId - Meter point EVSE identifier
   * @param options.request - Aligned MeterValues request for one sampling boundary
   * @param options.responseTimeoutMs - Request response timeout in milliseconds
   * @param options.restoreIntervalBaselines - Bounded per-owner baseline restorations after a failed send.
   * @param options.triggerMessage - Whether the request was initiated by TriggerMessage.
   * @param options.publicKeyDeliveryTokens - Signing reservations owned by this exact request.
   * @param options.onSettled - Called after this request's delivery-dependent state has been resolved.
   * @returns The drain operation for its first request, or an immediate acknowledgement when queued
   */
  public static sendClockAlignedMeterValuesRequest (
    chargingStation: ChargingStation,
    options: {
      evseId: number
      onSettled?: (definitivelyRejected: boolean) => void
      publicKeyDeliveryTokens?: readonly PublicKeyDeliveryToken[]
      request: OCPP20MeterValuesRequest
      responseTimeoutMs?: number
      restoreIntervalBaselines?: readonly IntervalBaselineRestore[]
      triggerMessage?: boolean
    }
  ): Promise<void> {
    const {
      evseId,
      onSettled,
      publicKeyDeliveryTokens = [],
      request,
      responseTimeoutMs,
      restoreIntervalBaselines = [],
      triggerMessage = false,
    } = options
    let stationStates = OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.get(chargingStation)
    if (stationStates == null) {
      stationStates = new Map<number, ClockAlignedMeterValuesSendState>()
      OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.set(chargingStation, stationStates)
    }
    let state = stationStates.get(evseId)
    if (state == null) {
      state = {}
      stationStates.set(evseId, state)
    }
    const incomingRestores = new Map(
      restoreIntervalBaselines.map(restore => [restore.key, restore])
    )
    const rejectIncoming = (): Promise<void> => {
      const rejected: PendingClockAlignedMeterValuesRequest = {
        publicKeyDeliveryTokens: [...publicKeyDeliveryTokens],
        request,
        responseTimeoutMs: responseTimeoutMs ?? 0,
        restoreIntervalBaselines: incomingRestores,
        settleCallbacks: onSettled != null ? [onSettled] : [],
        triggerMessage,
      }
      settlePendingClockAlignedRequest(chargingStation, state, rejected, true)
      if (state.inFlight == null && state.pending == null && state.triggerReserved !== true) {
        stationStates.delete(evseId)
      }
      return Promise.resolve()
    }
    if (triggerMessage) {
      if (state.triggerReserved !== true) return rejectIncoming()
      delete state.triggerReserved
    } else if (state.triggerReserved === true) {
      return rejectIncoming()
    }

    const incomingRequiresExactDelivery = clockAlignedRequestRequiresExactDelivery({
      publicKeyDeliveryTokens: [...publicKeyDeliveryTokens],
      request,
      triggerMessage,
    })
    const previousPending = state.pending
    if (
      previousPending != null &&
      (incomingRequiresExactDelivery || clockAlignedRequestRequiresExactDelivery(previousPending))
    ) {
      return rejectIncoming()
    }
    state.pending = {
      publicKeyDeliveryTokens: [...publicKeyDeliveryTokens],
      request:
        previousPending == null
          ? request
          : coalesceClockAlignedMeterValuesRequests(previousPending.request, request),
      responseTimeoutMs:
        responseTimeoutMs ??
        OCPP20ServiceUtils.readVariableAsIntervalMs(
          chargingStation,
          OCPP20ComponentName.OCPPCommCtrlr,
          OCPP20RequiredVariableName.MessageTimeout,
          Constants.DEFAULT_MESSAGE_TIMEOUT_SECONDS,
          'Default'
        ),
      restoreIntervalBaselines: mergeIntervalBaselineRestores(
        previousPending?.restoreIntervalBaselines ?? new Map(),
        incomingRestores
      ),
      settleCallbacks: [
        ...(previousPending?.settleCallbacks ?? []),
        ...(onSettled != null ? [onSettled] : []),
      ],
      triggerMessage,
    }
    if (state.inFlight != null) return Promise.resolve()

    const sendState = state
    const restorePending = (failed: PendingClockAlignedMeterValuesRequest): void => {
      const later = sendState.pending
      if (later == null) {
        sendState.pending = failed
        return
      }
      if (clockAlignedRequestRequiresExactDelivery(failed)) {
        settlePendingClockAlignedRequest(chargingStation, sendState, later, true)
        sendState.pending = failed
        return
      }
      if (clockAlignedRequestRequiresExactDelivery(later)) {
        settlePendingClockAlignedRequest(chargingStation, sendState, failed, true)
        return
      }
      sendState.pending = {
        publicKeyDeliveryTokens: later.publicKeyDeliveryTokens,
        request: coalesceClockAlignedMeterValuesRequests(failed.request, later.request),
        responseTimeoutMs: later.responseTimeoutMs,
        restoreIntervalBaselines: mergeIntervalBaselineRestores(
          failed.restoreIntervalBaselines,
          later.restoreIntervalBaselines
        ),
        settleCallbacks: [...failed.settleCallbacks, ...later.settleCallbacks],
        triggerMessage: later.triggerMessage,
      }
    }
    const drain = async (): Promise<void> => {
      while (sendState.pending != null) {
        const pending = sendState.pending
        delete sendState.pending
        if (
          !chargingStation.isWebSocketConnectionOpened() ||
          !OCPP20ServiceUtils.registrationAllowsClockAlignedSend(chargingStation, pending) ||
          OCPP20ServiceUtils.isChargingStationStopping(chargingStation)
        ) {
          settlePendingClockAlignedRequest(chargingStation, sendState, pending, true)
          break
        }
        sendState.inFlightRequiresExactDelivery = clockAlignedRequestRequiresExactDelivery(pending)
        const responseState: ClockAlignedRequestResponseState = {
          confirmedRejected: false,
          received: false,
          sent: false,
          transportErrorAmbiguous: false,
          transportErrorClassified: false,
        }
        const lifecycleAbortSignal = chargingStation.lifecycleAbortSignal
        try {
          await OCPP20ServiceUtils.sendClockAlignedPendingMeterValuesRequest(
            chargingStation,
            sendState,
            pending,
            responseState
          )
        } catch (error: unknown) {
          const hasLaterPending = stationStates.get(evseId)?.pending != null
          OCPP20ServiceUtils.handleClockAlignedSendFailure(
            chargingStation,
            sendState,
            pending,
            responseState,
            lifecycleAbortSignal,
            restorePending,
            hasLaterPending
          )
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.sendClockAlignedMeterValuesRequest: Error sending clock-aligned '${OCPP20RequestCommand.METER_VALUES}':`,
            error
          )
          if (hasLaterPending) continue
          break
        } finally {
          delete sendState.inFlightRequiresExactDelivery
        }
      }
    }
    const startDrain = async (): Promise<void> => {
      const ownedDrain = drain()
      sendState.inFlight = ownedDrain
      try {
        await ownedDrain
      } finally {
        if (sendState.inFlight === ownedDrain) {
          delete sendState.inFlightRequiresExactDelivery
          if (sendState.pending == null) {
            delete sendState.inFlight
            if (sendState.triggerReserved !== true) stationStates.delete(evseId)
          } else {
            await startDrain()
          }
        }
        if (isEmpty(stationStates)) {
          OCPP20ServiceUtils.clockAlignedMeterValuesSendStates.delete(chargingStation)
        }
      }
    }
    return startDrain()
  }

  /**
   * Send the queued TransactionEvent generation present after acquiring the
   * connector delivery lock. Events appended during replay remain queued for a
   * later generation so reconnect resumption cannot be starved by producers.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier whose queue to drain
   * @param evseId - Optional EVSE identifier for EVSE-local connector ids
   */
  public static async sendQueuedTransactionEvents (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId?: number
  ): Promise<void> {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (connectorStatus == null) return
    const lifecycleAbortSignal = chargingStation.lifecycleAbortSignal
    await OCPP20ServiceUtils.serializeTransactionEventDelivery(connectorStatus, () => {
      const eligibleEvents = new Set(connectorStatus.transactionEventQueue ?? [])
      return OCPP20ServiceUtils.drainQueuedTransactionEvents(
        chargingStation,
        connectorId,
        connectorStatus,
        lifecycleAbortSignal,
        evseId,
        eligibleEvents
      )
    })
  }

  /**
   * Send a TransactionEvent request to the CSMS, or queue it if offline.
   * @param chargingStation - Target charging station
   * @param options - Event knobs
   * @param options.eventType - Transaction event type (Started, Updated, Ended)
   * @param options.triggerReason - Reason that triggered the event
   * @param options.connectorId - Connector identifier
   * @param options.transactionId - Transaction identifier
   * @param options.eventOptions - Additional transaction event options
   * @param options.requestParams - Optional transport behavior overrides
   * @param options.transactionMeterValueDelivery - Optional transaction MeterValues serialization owner
   * @param options.startedOwnership - Provisional state required before a Started delivery
   * @param options.queueBeforeDelivery - Whether to durably admit this event before attempting transport
   * @returns Promise resolving to the TransactionEvent response
   */
  public static sendTransactionEvent (
    chargingStation: ChargingStation,
    options: {
      connectorId: number
      eventOptions?: Omit<OCPP20TransactionEventOptions, 'eventType'>
      eventType: OCPP20TransactionEventEnumType
      queueBeforeDelivery?: boolean
      requestParams?: RequestParams
      startedOwnership?: 'pending' | 'starting'
      transactionId: string
      transactionMeterValueDelivery?: TransactionMeterValueDelivery
      triggerReason: OCPP20TriggerReasonEnumType
    }
  ): Promise<OCPP20TransactionEventResponse> {
    const {
      connectorId,
      eventOptions = {},
      eventType,
      queueBeforeDelivery = false,
      requestParams,
      startedOwnership,
      transactionId,
      transactionMeterValueDelivery,
      triggerReason,
    } = options
    return OCPP20ServiceUtils.sendTransactionEventWithPredecessors(
      chargingStation,
      eventType,
      triggerReason,
      connectorId,
      transactionId,
      eventOptions,
      {
        preparedMeterValueDelivery: transactionMeterValueDelivery,
        queueBeforeDelivery,
        requestParams,
        startedOwnership,
      }
    )
  }

  /**
   * Start periodic collection of TxEnded meter values for a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier
   * @param interval - Collection interval in milliseconds
   * @param evseId - Optional EVSE identifier for EVSE-local connector ids
   */
  public static startEndedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    interval: number,
    evseId?: number
  ): void {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (connectorStatus == null) {
      return
    }
    connectorStatus.transactionEndedMeterValues ??= []
    if (interval <= 0) {
      return
    }
    if (connectorStatus.transactionEndedMeterValuesSetInterval != null) {
      OCPP20ServiceUtils.stopEndedMeterValues(chargingStation, connectorId, evseId)
    }
    let lastSampleAt = Date.now()
    let elapsedIntervalCarry = 0
    connectorStatus.transactionEndedMeterValuesSetInterval = setInterval(() => {
      ;(async () => {
        const activeConnectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
        if (
          activeConnectorStatus?.transactionStarted !== true ||
          activeConnectorStatus.transactionEnding === true ||
          activeConnectorStatus.transactionId == null
        ) {
          return
        }
        elapsedIntervalCarry += interval
        const transactionId = activeConnectorStatus.transactionId.toString()
        const delivery = TransactionMeterValueDeliveryBarrier.beginIfIdle(
          activeConnectorStatus,
          transactionId
        )
        if (delivery == null) return
        const deliveryTurn = delivery.waitForTurn()
        if (deliveryTurn != null) await deliveryTurn
        const currentConnectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
        if (
          currentConnectorStatus !== activeConnectorStatus ||
          currentConnectorStatus.transactionStarted !== true ||
          currentConnectorStatus.transactionEnding === true ||
          currentConnectorStatus.transactionId?.toString() !== transactionId
        ) {
          delivery.settle(true)
          return
        }
        try {
          const sampleAt = Date.now()
          const elapsedInterval = Math.max(elapsedIntervalCarry, sampleAt - lastSampleAt)
          const measurandsKey = buildConfigKey(
            OCPP20ComponentName.SampledDataCtrlr,
            OCPP20RequiredVariableName.TxEndedMeasurands
          )
          const meterValue = OCPP20ServiceUtils.buildTransactionMeterValue(chargingStation, {
            connectorId,
            evseId,
            interval: elapsedInterval,
            measurandsKey,
            transactionId,
          })
          if (isNotEmptyArray(meterValue.sampledValue)) {
            appendBoundedCollectedEndedMeterValue(currentConnectorStatus, meterValue)
          }
          lastSampleAt = sampleAt
          elapsedIntervalCarry = 0
          delivery.settle()
        } catch (error) {
          delivery.settle(true)
          throw error
        }
      })().catch((error: unknown) => {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.startEndedMeterValues: Error collecting terminal MeterValues:`,
          error
        )
      })
    }, clampToSafeTimerValue(interval))
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.startEndedMeterValues: TxEndedInterval started every ${formatDurationMilliSeconds(interval)}`
    )
  }

  public static async startTransactionOnConnector (
    chargingStation: ChargingStation,
    connectorId: number,
    idTag?: string
  ): Promise<StartTransactionResult> {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus?.transactionPending === true && connectorStatus.remoteStartId != null) {
      return { accepted: false }
    }
    const transactionId = OCPP20ServiceUtils.resolveTransactionId(
      chargingStation,
      connectorId,
      connectorStatus
    )
    // Create coherent session BEFORE building the Transaction.Started MeterValue
    // so the coherent gate in `buildMeterValue` runs against a live session
    // (E02.FR.09 measurands from a physics-consistent initial state).
    // Idempotent — a duplicate call from the response handler is a no-op.
    chargingStation.createCoherentSession(transactionId, connectorId)
    const startedMeterValues = OCPP20ServiceUtils.buildTransactionStartedMeterValues(
      chargingStation,
      transactionId
    )
    if (isNotEmptyArray(startedMeterValues) && connectorStatus != null) {
      connectorStatus.transactionBeginMeterValue = startedMeterValues[0] as MeterValue
    }
    let response
    if (connectorStatus != null) connectorStatus.transactionStarting = true
    try {
      response = await OCPP20ServiceUtils.sendTransactionEvent(chargingStation, {
        connectorId,
        eventOptions: {
          idToken:
            idTag != null ? { idToken: idTag, type: OCPP20IdTokenEnumType.ISO14443 } : undefined,
          ...(isNotEmptyArray(startedMeterValues) && { meterValue: startedMeterValues }),
        },
        eventType: OCPP20TransactionEventEnumType.Started,
        startedOwnership: 'starting',
        transactionId,
        triggerReason: OCPP20TriggerReasonEnumType.Authorized,
      })
    } catch (error) {
      if (error instanceof TransactionEventDeliveryError && error.outcome === 'ownership-lost') {
        return { accepted: false }
      }
      OCPP20ServiceUtils.recoverFailedTransactionStart(
        chargingStation,
        connectorId,
        connectorStatus,
        transactionId
      )
      throw error
    } finally {
      if (connectorStatus?.transactionId?.toString() === transactionId) {
        connectorStatus.transactionStarting = false
      }
    }
    return {
      accepted: OCPP20ServiceUtils.finalizeTransactionStart(
        chargingStation,
        connectorId,
        connectorStatus,
        response,
        idTag
      ),
    }
  }

  /**
   * Start periodic TransactionEvent(Updated) with meter values for a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier
   * @param interval - Sending interval in milliseconds
   * @param evseId - Optional EVSE identifier for EVSE-local connector ids
   */
  public static startUpdatedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    interval: number,
    evseId?: number
  ): void {
    const initialConnectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (initialConnectorStatus == null) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: Connector ${connectorId.toString()} not found`
      )
      return
    }
    if (interval <= 0) {
      logger.debug(
        `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: TxUpdatedInterval is ${interval.toString()}, not starting periodic TransactionEvent`
      )
      return
    }
    delete initialConnectorStatus.transactionRestored
    if (initialConnectorStatus.transactionUpdatedMeterValuesSetInterval != null) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: TxUpdatedInterval already started, stopping first`
      )
      OCPP20ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId, evseId)
    }
    let lastSampleAt = Date.now()
    let elapsedIntervalCarry = 0
    initialConnectorStatus.transactionUpdatedMeterValuesSetInterval = setInterval(() => {
      ;(async () => {
        const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
        if (
          connectorStatus?.transactionStarted !== true ||
          connectorStatus.transactionEnding === true ||
          connectorStatus.transactionId == null
        ) {
          return
        }
        if (
          connectorStatus.transactionDeauthorized === true &&
          connectorStatus.transactionDeauthorizedEnergyWh != null
        ) {
          const maxEnergy = OCPP20ServiceUtils.readVariableAsInteger(
            chargingStation,
            OCPP20ComponentName.TxCtrlr,
            OCPP20OptionalVariableName.MaxEnergyOnInvalidId,
            0
          )
          const currentEnergy = connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0
          const energySinceDeauth = currentEnergy - connectorStatus.transactionDeauthorizedEnergyWh
          if (maxEnergy > 0 && energySinceDeauth >= maxEnergy) {
            const resolvedEvseId = evseId ?? chargingStation.getEvseIdByConnectorId(connectorId)
            await OCPP20ServiceUtils.requestStopTransaction(
              chargingStation,
              connectorId,
              resolvedEvseId,
              OCPP20TriggerReasonEnumType.Deauthorized,
              OCPP20ReasonEnumType.DeAuthorized,
              connectorStatus.transactionId.toString()
            )
            return
          }
        }
        elapsedIntervalCarry += interval
        const transactionId = connectorStatus.transactionId.toString()
        const delivery = TransactionMeterValueDeliveryBarrier.beginIfIdle(
          connectorStatus,
          transactionId
        )
        if (delivery == null) return
        const deliveryTurn = delivery.waitForTurn()
        if (deliveryTurn != null) await deliveryTurn
        if (
          chargingStation.getConnectorStatus(connectorId, evseId)?.transactionStarted !== true ||
          Boolean(connectorStatus.transactionEnding) ||
          connectorStatus.transactionId.toString() !== transactionId
        ) {
          delivery.settle(true)
          return
        }
        try {
          const sampleAt = Date.now()
          const elapsedInterval = Math.max(elapsedIntervalCarry, sampleAt - lastSampleAt)
          const meterValue = OCPP20ServiceUtils.buildTransactionMeterValue(chargingStation, {
            connectorId,
            evseId,
            interval: elapsedInterval,
            measurandsKey: buildConfigKey(
              OCPP20ComponentName.SampledDataCtrlr,
              OCPP20RequiredVariableName.TxUpdatedMeasurands
            ),
            transactionId,
          })
          lastSampleAt = sampleAt
          elapsedIntervalCarry = 0
          // OCPP 2.0.1 `MeterValueType.sampledValue` cardinality is `1..*`, while
          // `TransactionEventRequest.meterValue` is `0..*`: when `TxUpdatedMeasurands`
          // yields no sampled values, omit the `meterValue` field entirely rather
          // than send an empty-wrapper schema violation.
          const eventPayload = {
            ...(isNotEmptyArray(meterValue.sampledValue) && { meterValue: [meterValue] }),
            ...(evseId != null && { evseId }),
          }
          await OCPP20ServiceUtils.sendTransactionEvent(chargingStation, {
            connectorId,
            eventOptions: eventPayload,
            eventType: OCPP20TransactionEventEnumType.Updated,
            transactionId,
            transactionMeterValueDelivery: delivery,
            triggerReason: OCPP20TriggerReasonEnumType.MeterValuePeriodic,
          })
        } catch (error) {
          delivery.settle(true)
          throw error
        }
      })().catch((error: unknown) => {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: Error sending periodic TransactionEvent:`,
          error
        )
      })
    }, clampToSafeTimerValue(interval))
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.startUpdatedMeterValues: TxUpdatedInterval started every ${formatDurationMilliSeconds(interval)}`
    )
  }

  /**
   * Stop all active transactions on the charging station or a specific EVSE.
   * @param chargingStation - Target charging station
   * @param triggerReason - Trigger reason for stop events
   * @param stoppedReason - Reason the transactions were stopped
   * @param evseId - Optional EVSE identifier to limit scope
   */
  public static async stopAllTransactions (
    chargingStation: ChargingStation,
    triggerReason: OCPP20TriggerReasonEnumType = OCPP20TriggerReasonEnumType.RemoteStop,
    stoppedReason: OCPP20ReasonEnumType = OCPP20ReasonEnumType.Remote,
    evseId?: number
  ): Promise<void> {
    const terminationPromises: Promise<unknown>[] = []
    for (const {
      connectorId,
      evseId: targetEvseId,
    } of OCPP20ServiceUtils.iterateTransactionConnectors(chargingStation, evseId)) {
      terminationPromises.push(
        OCPP20ServiceUtils.requestStopTransaction(
          chargingStation,
          connectorId,
          targetEvseId,
          triggerReason,
          stoppedReason
        ).catch((error: unknown) => {
          logger.error(
            `${chargingStation.logPrefix()} ${moduleName}.stopAllTransactions: Error stopping transaction on connector ${connectorId.toString()}:`,
            error
          )
        })
      )
    }
    if (isNotEmptyArray(terminationPromises)) {
      await Promise.all(terminationPromises)
    }
  }

  /**
   * Stop periodic TxEnded meter value collection for a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier
   * @param evseId - Optional EVSE identifier for EVSE-local connector ids
   */
  public static stopEndedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId?: number
  ): void {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (connectorStatus?.transactionEndedMeterValuesSetInterval != null) {
      clearInterval(connectorStatus.transactionEndedMeterValuesSetInterval)
      delete connectorStatus.transactionEndedMeterValuesSetInterval
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.stopEndedMeterValues: TxEndedInterval stopped`
      )
    }
  }

  public static async stopTransactionOnConnector (
    chargingStation: ChargingStation,
    connectorId: number,
    reason?: StopTransactionReason
  ): Promise<StopTransactionResult> {
    const evseId = chargingStation.getEvseIdByConnectorId(connectorId)
    if (evseId == null) {
      logger.warn(
        `${chargingStation.logPrefix()} stopTransactionOnConnector: cannot resolve EVSE ID for connector ${connectorId.toString()}, skipping`
      )
      return { accepted: false }
    }
    const { stoppedReason, triggerReason } = mapStopReasonToOCPP20(reason)
    const response = await OCPP20ServiceUtils.requestStopTransaction(
      chargingStation,
      connectorId,
      evseId,
      triggerReason,
      stoppedReason
    )
    return {
      accepted:
        response.idTokenInfo == null ||
        response.idTokenInfo.status === OCPP20AuthorizationStatusEnumType.Accepted,
    }
  }

  /**
   * Stop periodic TransactionEvent(Updated) sending for a connector.
   * @param chargingStation - Target charging station
   * @param connectorId - Connector identifier
   * @param evseId - Optional EVSE identifier for EVSE-local connector ids
   */
  public static stopUpdatedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId?: number
  ): void {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (connectorStatus?.transactionUpdatedMeterValuesSetInterval != null) {
      clearInterval(connectorStatus.transactionUpdatedMeterValuesSetInterval)
      delete connectorStatus.transactionUpdatedMeterValuesSetInterval
      logger.info(
        `${chargingStation.logPrefix()} ${moduleName}.stopUpdatedMeterValues: TxUpdatedInterval stopped`
      )
    }
  }

  public static updateAuthorizationCache (
    chargingStation: ChargingStation,
    idToken: OCPP20IdTokenType,
    idTokenInfo: OCPP20IdTokenInfoType
  ): void {
    try {
      const authService = OCPPAuthServiceFactory.getInstance(chargingStation)
      authService.updateCacheEntry(
        idToken.idToken,
        mapOCPP20AuthorizationStatus(idTokenInfo.status),
        idTokenInfo.cacheExpiryDateTime,
        mapOCPP20TokenType(idToken.type)
      )
    } catch (error: unknown) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.updateAuthorizationCache: Error updating auth cache:`,
        error
      )
    }
  }

  /**
   * Waits until all transaction-event work currently serialized for a connector has settled.
   * New work chained while waiting is included before this method resolves.
   * @param connectorStatus - Connector whose delivery chain must settle
   */
  public static async waitForTransactionEventDelivery (
    connectorStatus: ConnectorStatus
  ): Promise<void> {
    let pending = OCPP20ServiceUtils.transactionEventSendChains.get(connectorStatus)
    while (pending != null) {
      await pending.catch(() => undefined)
      const next = OCPP20ServiceUtils.transactionEventSendChains.get(connectorStatus)
      if (next === pending) return
      pending = next
    }
  }

  /**
   * Waits for every registered transaction termination currently owned by this station.
   * Operations registered while waiting are included, and rejection does not prevent a
   * later stopAllTransactions pass from retrying the active transaction.
   * @param chargingStation - Station whose connector terminations must settle
   */
  public static async waitForTransactionTerminations (
    chargingStation: ChargingStation
  ): Promise<void> {
    for (;;) {
      const pending: Promise<OCPP20TransactionEventResponse>[] = []
      const seen = new Set<Promise<OCPP20TransactionEventResponse>>()
      for (const { connectorStatus } of chargingStation.iterateConnectors(true)) {
        const promise = OCPP20ServiceUtils.stopTransactionOperations.get(connectorStatus)?.promise
        if (promise != null && !seen.has(promise)) {
          seen.add(promise)
          pending.push(promise)
        }
      }
      if (isEmpty(pending)) return
      await Promise.allSettled(pending) // NOSONAR -- sequential by design
    }
  }

  private static advanceSharedOwnerTransactionEnergy (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState
  ): void {
    const { chargingStation, timestamp } = context
    if (state.sharedEvseEnergyOwnerConnectorId == null) {
      return
    }
    for (const [connectorId, connectorStatus] of state.connectors) {
      if (
        connectorId === state.sharedEvseEnergyOwnerConnectorId ||
        !canAdvanceAlignedEnergy(connectorStatus)
      ) {
        continue
      }
      const transactionId = connectorStatus.transactionId
      const session =
        transactionId != null ? chargingStation.getCoherentSession(transactionId) : undefined
      if (session == null) continue
      const sample = computeCoherentSampleAtTime(
        chargingStation,
        connectorStatus,
        session,
        {
          intervalMs: context.transactionEnergyNominalInterval ?? context.alignedInterval,
          nowMs: timestamp.getTime(),
          rootSeed: resolveRootSeed(chargingStation.stationInfo),
        },
        state.evseId
      )
      advanceTransactionEnergyRegister(connectorStatus, sample.deltaEnergyWh)
      connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = timestamp
      const pendingSharedEnergyWh = consumePendingSharedEnergy(session, sample.deltaEnergyWh)
      if (state.sharedOwnerSession != null) {
        recordPendingSharedEnergy(state.sharedOwnerSession, pendingSharedEnergyWh)
      } else {
        advanceConnectorEnergyRegister(state.sharedOwnerStatus, pendingSharedEnergyWh)
        advanceStationEnergyRegister(
          chargingStation,
          state.evseId,
          session.currentType,
          MeterValueLocation.OUTLET,
          pendingSharedEnergyWh
        )
        if (state.evseEnergyActiveImportRegisterValue != null) {
          state.evseEnergyActiveImportRegisterValue += pendingSharedEnergyWh
        }
      }
    }
  }

  private static applyRecoverableIntervalEnergy (
    chargingStation: ChargingStation,
    terminalMeterValues: OCPP20MeterValue[],
    meterValues: OCPP20MeterValue[],
    finalMeterValue: OCPP20MeterValue,
    recoverableIntervalEnergy: number
  ): void {
    if (recoverableIntervalEnergy <= 0) return
    if (isEndedIntervalRecoverySigningRequired(chargingStation)) {
      if (!hasSignedTerminalImportRegister(terminalMeterValues)) {
        throw new TransactionEventSignedEvidenceError()
      }
      return
    }
    finalMeterValue.sampledValue.push({
      context: OCPP20ReadingContextEnumType.TRANSACTION_END,
      location: OCPP20LocationEnumType.Outlet,
      measurand: OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL,
      unitOfMeasure: { unit: OCPP20UnitEnumType.WATT_HOUR },
      value: recoverableIntervalEnergy,
    })
    if (!meterValues.includes(finalMeterValue)) {
      meterValues.push(finalMeterValue)
    }
  }

  private static assertTransactionEventDeliveryCanStart (
    context: SendTransactionEventContext,
    publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
  ): void {
    const {
      chargingStation,
      connectorId,
      connectorStatus,
      eventType,
      evseId,
      startedOwnership,
      terminalDeliveryIsCurrent,
      transactionId,
    } = context
    OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    if (eventType === OCPP20TransactionEventEnumType.Started && startedOwnership != null) {
      assertStartedTransactionOwnership(
        chargingStation,
        connectorStatus,
        connectorId,
        evseId,
        transactionId,
        startedOwnership,
        publicKeyDeliveryToken
      )
    }
  }

  private static assertTransactionEventLifecycleIsCurrent (
    state: TransactionEventDeliveryState,
    definitelyUnsent = false
  ): void {
    const { chargingStation } = state.context
    if (
      !OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, state.lifecycleAbortSignal)
    ) {
      throw new TransactionEventDeliveryError(
        'aborted',
        new BaseError('TransactionEvent lifecycle generation was sealed'),
        false,
        definitelyUnsent
      )
    }
  }

  private static async awaitPostTransactionDelay (
    postTransactionDelay: number,
    lifecycleAbortSignal: AbortSignal | undefined
  ): Promise<void> {
    if (lifecycleAbortSignal == null) {
      await sleep(secondsToMilliseconds(postTransactionDelay))
    } else {
      await interruptibleSleep(secondsToMilliseconds(postTransactionDelay), lifecycleAbortSignal)
    }
  }

  private static blockTransactionEventDeliveryUntilPredecessorsSettle (
    state: TransactionEventDeliveryState,
    queuedEvent: QueuedTransactionEvent
  ): Promise<void> | undefined {
    const { connectorStatus, endedPredecessors } = state.context
    if (endedPredecessors == null || isEmpty(endedPredecessors.dependencies)) return
    state.predecessorReconciliationReady = false
    blockTransactionEventQueueEntry(queuedEvent)
    queuedEvent.meterValuePredecessorsPending = true
    invalidateTransactionEventQueueAccounting(connectorStatus)
    state.predecessorSettlement ??= Promise.all(
      endedPredecessors.dependencies.map(dependency => dependency.waitForSettlement())
    )
      .then(rejectionResults =>
        OCPP20ServiceUtils.reconcileTransactionEventPredecessors(
          state,
          queuedEvent,
          rejectionResults
        )
      )
      .catch((error: unknown) => {
        OCPP20ServiceUtils.handleTransactionEventPredecessorFailure(state, queuedEvent, error)
      })
      .finally(() => {
        OCPP20ServiceUtils.finishTransactionEventPredecessorSettlement(state, queuedEvent)
      })
    return state.predecessorSettlement
  }

  private static buildClockAlignedConnectorMeterValueOptions (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    transactionId: number | string | undefined,
    stationBaseline: OCPP20SampledValue[] | undefined,
    evseAlignedPhysicalIntervalEnergyWh: number | undefined
  ): Parameters<typeof buildClockAlignedConnectorMeterValue>[1] {
    const { alignedEnergySamples, chargingStation, timestamp, transactionEnergyNominalInterval } =
      context
    return {
      connectorId,
      deferEnergyInterval: state.suppressEvseEmission,
      ...(evseAlignedPhysicalIntervalEnergyWh != null && {
        energyIntervalWhOverride: evseAlignedPhysicalIntervalEnergyWh,
      }),
      suppressSigning: state.suppressEvseEmission,
      ...(state.evseId !== 0 &&
        (alignedEnergySamples ||
          (transactionId != null && chargingStation.getCoherentSession(transactionId) != null)) &&
        canAdvanceAlignedEnergy(connectorStatus) &&
        transactionId != null && {
        advanceEnergy:
            state.sharedEvseEnergyOwnerConnectorId == null ||
            connectorId === state.sharedEvseEnergyOwnerConnectorId,
        ...(connectorId === state.sharedEvseEnergyOwnerConnectorId && {
          energyElapsedInterval: state.sharedEnergyInterval,
        }),
        ...(transactionEnergyNominalInterval != null && {
          energyNominalInterval: transactionEnergyNominalInterval,
        }),
      }),
      ...(state.evseId === 0 && {
        idle: !chargingStation
          .iterateConnectors(true)
          .some(({ connectorStatus: entryConnectorStatus }) =>
            hasOngoingTransaction(entryConnectorStatus)
          ),
        sampledValueBaseline: stationBaseline,
      }),
      ...(state.usesEvseMeterTemplate &&
        (!state.evseInTransaction ||
          chargingStation.stationInfo?.meteringPerTransaction !== true) && {
        energyRegisterWhOverride: state.evseEnergyActiveImportRegisterValue,
      }),
      evseId: state.evseId,
      timestamp,
      ...(transactionId != null && { transactionId }),
    }
  }

  /**
   * Builds a queued TransactionEvent record from the connector energy state and
   * the request payload.
   * @param connectorStatus - Connector owning the transaction queue
   * @param request - TransactionEvent request payload
   * @param meterValuePredecessorsPending - Keep the queued update pending until its predecessors drain
   * @param ownerConnectorId - Connector id of the queue owner
   * @param ownerEvseId - EVSE id of the queue owner
   * @returns The queued event record
   */
  private static buildQueuedTransactionEvent (
    connectorStatus: ConnectorStatus,
    request: OCPP20TransactionEventRequest,
    meterValuePredecessorsPending: boolean,
    ownerConnectorId: number,
    ownerEvseId: number
  ): QueuedTransactionEvent {
    return {
      deliveryAttempted: false,
      ownerConnectorId,
      ownerEvseId,
      ...(meterValuePredecessorsPending && { meterValuePredecessorsPending: true }),
      request,
      seqNo: request.seqNo,
      timestamp: new Date(),
      ...buildPersistentTransactionEnergyIntervalState(
        connectorStatus.transactionEnergyActiveImportIntervalBaselines
      ),
      ...(getTransactionIntervalConsumptions(request.meterValue) != null && {
        transactionEnergyActiveImportIntervalConsumption: getTransactionIntervalConsumptions(
          request.meterValue
        ),
      }),
      ...(connectorStatus.transactionEnergyActiveImportRegisterValue != null && {
        transactionEnergyActiveImportRegisterValue:
          connectorStatus.transactionEnergyActiveImportRegisterValue,
      }),
    }
  }

  private static buildSharedClockAlignedIntervalSamples (
    chargingStation: ChargingStation,
    meterValue: OCPP20MeterValue,
    dcEfficiency: number,
    stationAlignedPhysicalIntervalEnergyWh: number | undefined,
    transactionAlignedIntervalEnergyWh: number
  ): OCPP20SampledValue[] {
    if (
      stationAlignedPhysicalIntervalEnergyWh == null ||
      (chargingStation.stationInfo?.meteringPerTransaction === true &&
        transactionAlignedIntervalEnergyWh > 0)
    ) {
      return []
    }
    const samplesByIdentity = new Map<string, OCPP20SampledValue>()
    for (const sample of meterValue.sampledValue) {
      if (sample.measurand !== OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL) {
        continue
      }
      const normalizedSample: OCPP20SampledValue = {
        ...sample,
        phase: undefined,
        unitOfMeasure: {
          multiplier: 0,
          unit: OCPP20UnitEnumType.WATT_HOUR,
        },
        value:
          chargingStation.stationInfo?.currentOutType === CurrentType.DC &&
          sample.location === OCPP20LocationEnumType.Inlet
            ? stationAlignedPhysicalIntervalEnergyWh / dcEfficiency
            : stationAlignedPhysicalIntervalEnergyWh,
      }
      const identity = JSON.stringify([
        normalizedSample.measurand,
        normalizedSample.context,
        normalizedSample.location,
        canonicalizeCustomData(normalizedSample.customData),
      ])
      if (!samplesByIdentity.has(identity)) {
        samplesByIdentity.set(identity, normalizedSample)
      }
    }
    return [...samplesByIdentity.values()]
  }

  private static buildTerminalMeterValues (
    chargingStation: ChargingStation,
    options: {
      alignedMeasurandsKey: string
      boundaryTimestamp: Date
      connectorId: number
      evseId?: number
      measurandsKey: string
      transactionId: number | string
    }
  ): { alignedFinalMeterValue: OCPP20MeterValue; finalMeterValue: OCPP20MeterValue } {
    const {
      alignedMeasurandsKey,
      boundaryTimestamp,
      connectorId,
      evseId,
      measurandsKey,
      transactionId,
    } = options
    let finalMeterValue: OCPP20MeterValue = { sampledValue: [], timestamp: boundaryTimestamp }
    let alignedFinalMeterValue: OCPP20MeterValue = {
      sampledValue: [],
      timestamp: boundaryTimestamp,
    }
    try {
      finalMeterValue = OCPP20ServiceUtils.buildTransactionMeterValue(chargingStation, {
        connectorId,
        context: OCPP20ReadingContextEnumType.TRANSACTION_END,
        evseId,
        interval: getEnabledAlignedEnergyInterval(chargingStation) ?? 0,
        measurandsKey,
        timestamp: boundaryTimestamp,
        transactionId,
      })
    } catch (error) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.buildTransactionEndedMeterValues: ${getErrorMessage(error)}`
      )
    }
    if (
      getConfigurationKey(chargingStation, alignedMeasurandsKey)?.value != null ||
      isEndedIntervalRecoverySigningRequired(chargingStation)
    ) {
      try {
        alignedFinalMeterValue = buildClockAlignedConnectorMeterValue(
          chargingStation,
          {
            advanceEnergy: false,
            commitState: false,
            connectorId,
            evseId: evseId ?? connectorId,
            timestamp: boundaryTimestamp,
            transactionId,
          },
          getEnabledAlignedEnergyInterval(chargingStation) ?? 0,
          alignedMeasurandsKey,
          OCPP20ReadingContextEnumType.TRANSACTION_END
        )
      } catch (error) {
        logger.warn(
          `${chargingStation.logPrefix()} ${moduleName}.buildTransactionEndedMeterValues: Failed to build aligned terminal evidence: ${getErrorMessage(error)}`
        )
      }
    }
    return { alignedFinalMeterValue, finalMeterValue }
  }

  private static buildTransactionEndedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    transactionId: number | string,
    evseId?: number
  ): OCPP20MeterValue[] {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    const endedMeterValues = connectorStatus?.transactionEndedMeterValues ?? []
    if (!endedMeterValues.every(isOCPP20MeterValue)) {
      throw new BaseError('Stored transaction-ended MeterValues do not match OCPP 2.0.x')
    }
    const beginMeterValue = connectorStatus?.transactionBeginMeterValue
    if (beginMeterValue != null && !isOCPP20MeterValue(beginMeterValue)) {
      throw new BaseError('Stored transaction-begin MeterValue does not match OCPP 2.0.x')
    }
    const measurandsKey = buildConfigKey(
      OCPP20ComponentName.SampledDataCtrlr,
      OCPP20RequiredVariableName.TxEndedMeasurands
    )
    const alignedMeasurandsKey = buildConfigKey(
      OCPP20ComponentName.AlignedDataCtrlr,
      OCPP20RequiredVariableName.TxEndedMeasurands
    )
    const historicalBaselineWh =
      connectorStatus?.transactionEnergyActiveImportIntervalBaselines?.[measurandsKey]
    const historicalCarry =
      connectorStatus?.transactionEnergyActiveImportIntervalCarry?.[measurandsKey]
    const historicalCarryWh =
      typeof historicalCarry === 'number' &&
      Number.isFinite(historicalCarry) &&
      historicalCarry >= 0
        ? historicalCarry
        : 0
    const historicalRepresentedEnergyWh = OCPP20ServiceUtils.getRepresentedEndedIntervalEnergyWh(
      chargingStation,
      endedMeterValues,
      evseId
    )
    const representedIntervals: EnergyInterval[] = []
    let unmappedRepresentedEnergyWh = 0
    unmappedRepresentedEnergyWh += OCPP20ServiceUtils.recordRepresentedInterval(
      representedIntervals,
      historicalBaselineWh,
      historicalRepresentedEnergyWh,
      historicalCarryWh
    )
    const boundaryTimestamp = new Date()
    const { alignedFinalMeterValue, finalMeterValue } = OCPP20ServiceUtils.buildTerminalMeterValues(
      chargingStation,
      {
        alignedMeasurandsKey,
        boundaryTimestamp,
        connectorId,
        evseId,
        measurandsKey,
        transactionId,
      }
    )
    const finalRepresentedEnergyWh = OCPP20ServiceUtils.getRepresentedEndedIntervalEnergyWh(
      chargingStation,
      [finalMeterValue],
      evseId
    )
    const finalBaselineWh =
      connectorStatus?.transactionEnergyActiveImportIntervalBaselines?.[measurandsKey]
    unmappedRepresentedEnergyWh += OCPP20ServiceUtils.recordRepresentedInterval(
      representedIntervals,
      finalBaselineWh,
      finalRepresentedEnergyWh
    )
    const terminalMeterValues = [finalMeterValue, alignedFinalMeterValue].filter(meterValue =>
      isNotEmptyArray(meterValue.sampledValue)
    )
    const meterValues = [
      ...(beginMeterValue != null ? [beginMeterValue] : []),
      ...endedMeterValues,
      ...terminalMeterValues,
    ]
    const endedIntervalEnergyCoverage =
      connectorStatus != null
        ? buildEndedIntervalEnergyCoverage(
          connectorStatus,
          representedIntervals,
          unmappedRepresentedEnergyWh
        )
        : undefined
    const recoverableIntervalEnergy = endedIntervalEnergyCoverage?.recoveryEnergyWh ?? 0
    OCPP20ServiceUtils.applyRecoverableIntervalEnergy(
      chargingStation,
      terminalMeterValues,
      meterValues,
      finalMeterValue,
      recoverableIntervalEnergy
    )
    const endedRequestMeterValues = meterValues
    if (endedIntervalEnergyCoverage != null && isNotEmptyArray(endedRequestMeterValues)) {
      OCPP20ServiceUtils.endedIntervalEnergyCoverages.set(
        endedRequestMeterValues,
        endedIntervalEnergyCoverage
      )
    }
    return endedRequestMeterValues
  }

  private static async cleanupAndRetainEndedTransactionEvent (
    chargingStation: ChargingStation,
    options: {
      connectorId: number
      connectorStatus: ConnectorStatus
      evseId: number | undefined
      ownsTransaction: () => boolean
      transactionId: string
    }
  ): Promise<void> {
    const { connectorId, connectorStatus, evseId, ownsTransaction, transactionId } = options
    if (ownsTransaction()) {
      await OCPP20ServiceUtils.cleanupEndedTransaction(
        chargingStation,
        connectorId,
        connectorStatus,
        evseId,
        transactionId
      )
    }
    if (hasQueuedEndedTransactionEvent(connectorStatus, transactionId)) {
      try {
        await chargingStation.persistTransactionEventQueues()
        if (chargingStation.isWebSocketConnectionOpened() && chargingStation.inAcceptedState()) {
          OCPP20ServiceUtils.scheduleTransactionEventQueueDrain(
            chargingStation,
            connectorId,
            connectorStatus,
            evseId
          )
        }
      } catch (persistenceError: unknown) {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.terminateTransaction: Failed to persist retained Ended TransactionEvent:`,
          persistenceError
        )
      }
    }
  }

  private static async cleanupEndedQueuedTransactionEvent (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    eventConnectorId: number,
    eventEvseId: number | undefined,
    transactionId: string,
    drainState: QueuedTransactionEventDrainState,
    lifecycleAbortSignal?: AbortSignal
  ): Promise<boolean> {
    const transactionFinalized = await OCPP20ServiceUtils.cleanupEndedTransaction(
      chargingStation,
      eventConnectorId,
      connectorStatus,
      eventEvseId,
      transactionId
    )
    if (!OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
      return true
    }
    if (!transactionFinalized) chargingStation.saveTransactionEventQueues()
    drainState.queueChanged = false
    return false
  }

  private static clearQueuedTransactionEventInFlightStateIfCurrent (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queuedEvent: QueuedTransactionEvent,
    lifecycleAbortSignal?: AbortSignal
  ): void {
    if (OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
      clearTransactionEventQueueInFlight(connectorStatus, queuedEvent)
      OCPP20ServiceUtils.replayedTransactionEventOwners.delete(queuedEvent.request)
      OCPP20ServiceUtils.replayedTransactionEventRequests.delete(queuedEvent.request)
    }
  }

  private static completeTransactionEventDelivery (state: TransactionEventDeliveryState): void {
    OCPP20ServiceUtils.removeStagedTransactionEvent(state)
    retainPublicKeyDelivery(state.publicKeyDeliveryToken)
    OCPP20ServiceUtils.assertTransactionEventLifecycleIsCurrent(state)
  }

  private static consumeClockAlignedStationIntervalBaselines (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorId: number,
    connectorStatus: ConnectorStatus
  ): number | undefined {
    const { stationIntervalBaselineKey } = context
    const {
      evseIntervalBaselineBeforeBuild,
      hasConnectorStationBaselineAtStart,
      stationIntervalBaselinesSeeded,
      useInitialActiveIntervalObservation,
      usesEvseMeterTemplate,
    } = state
    if (usesEvseMeterTemplate) {
      if (
        !hasConnectorStationBaselineAtStart &&
        isValidEvseIntervalBaseline(evseIntervalBaselineBeforeBuild) &&
        !stationIntervalBaselinesSeeded
      ) {
        const sharedEvseEnergy = sumConnectorEnergyRegisters(state.connectorStatuses)
        const stationAlignedPhysicalIntervalEnergyWh = Math.max(
          0,
          sharedEvseEnergy - evseIntervalBaselineBeforeBuild
        )
        consumeConnectorsStationIntervalBaselines(state, stationIntervalBaselineKey)
        state.stationIntervalBaselinesSeeded = true
        return stationAlignedPhysicalIntervalEnergyWh
      }
      if (useInitialActiveIntervalObservation) {
        if (!stationIntervalBaselinesSeeded) {
          consumeConnectorsStationIntervalBaselines(state, stationIntervalBaselineKey)
          state.stationIntervalBaselinesSeeded = true
        }
        return undefined
      }
      return consumeConnectorsStationIntervalBaselines(state, stationIntervalBaselineKey)
    }
    return consumeConnectorEnergySinceBaseline(
      connectorStatus,
      stationIntervalBaselineKey,
      state.stationIntervalInitialBaselines.get(connectorId) ?? 0
    )
  }

  private static consumeEndedIntervalEnergyCarry (
    connectorStatus: ConnectorStatus,
    meterValues: readonly OCPP20MeterValue[] | undefined
  ): void {
    const carry = connectorStatus.transactionEnergyActiveImportIntervalCarry
    if (carry == null || meterValues == null) return
    const coverage = OCPP20ServiceUtils.endedIntervalEnergyCoverages.get(meterValues)
    if (coverage == null) return
    OCPP20ServiceUtils.endedIntervalEnergyCoverages.delete(meterValues)
    const baselines = connectorStatus.transactionEnergyActiveImportIntervalBaselines ?? {}
    for (const [key, value] of Object.entries(carry)) {
      if (!Number.isFinite(value) || value <= 0) {
        Reflect.deleteProperty(carry, key)
        continue
      }
      const baseline = baselines[key]
      const coveredEnergyWh =
        typeof baseline === 'number' && Number.isFinite(baseline)
          ? coverage.coveredDebtIntervals.reduce(
            (total, coveredInterval) =>
              total +
                getEnergyIntervalOverlap(
                  { end: baseline, start: baseline - value },
                  coveredInterval
                ),
            0
          )
          : coverage.legacyCoveredEnergyWh
      const remaining = Math.max(0, value - Math.min(value, coveredEnergyWh))
      if (remaining > 0) {
        carry[key] = remaining
      } else {
        Reflect.deleteProperty(carry, key)
      }
    }
    if (isEmpty(carry)) {
      delete connectorStatus.transactionEnergyActiveImportIntervalCarry
    }
  }

  private static consumeIdleConnectorEvseIntervalBaseline (
    state: ClockAlignedEvseSweepState,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    consumption: ClockAlignedIntervalBaselineConsumption
  ): number | undefined {
    consumption.evseIntervalBaseline = true
    if (!state.usesEvseMeterTemplate) {
      return consumeConnectorEnergySinceBaseline(
        connectorStatus,
        state.evseIntervalBaselineKey,
        state.stationIntervalInitialBaselines.get(connectorId) ?? 0
      )
    }
    const sharedEvseEnergy = sumConnectorEnergyRegisters(state.connectorStatuses)
    const { evseIntervalBaselineBeforeBuild } = state
    const evseIntervalBaseline = isValidEvseIntervalBaseline(evseIntervalBaselineBeforeBuild)
      ? evseIntervalBaselineBeforeBuild
      : sharedEvseEnergy
    state.evseStatus.energyActiveImportIntervalBaseline = sharedEvseEnergy
    return Math.max(0, sharedEvseEnergy - evseIntervalBaseline)
  }

  private static createTransactionEventDeliveryState (
    context: SendTransactionEventContext,
    inputs: Pick<
      TransactionEventDeliveryState,
      | 'isReservedTriggeredDelivery'
      | 'lifecycleAbortSignal'
      | 'queuedBehindTransactionEventDelivery'
      | 'transactionOwnedWhenQueued'
      | 'webSocketOpen'
    >
  ): TransactionEventDeliveryState {
    const {
      chargingStation,
      connectorId,
      connectorStatus,
      eventType,
      options,
      transactionId,
      triggerReason,
    } = context
    const { webSocketOpen } = inputs
    let publicKeyDeliveryToken = context.publicKeyDeliveryToken
    const transactionEventRequest = buildTransactionEvent(chargingStation, {
      connectorId,
      eventType,
      transactionId,
      ...options,
      triggerReason,
      ...(!webSocketOpen && { offline: true }),
    })
    publicKeyDeliveryToken =
      transferPublicKeyDelivery(publicKeyDeliveryToken, transactionEventRequest) ??
      claimPublicKeyDelivery(
        connectorStatus,
        transactionId,
        transactionEventRequest,
        transactionEventRequest.meterValue?.some(meterValue =>
          meterValue.sampledValue.some(sampledValue =>
            isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
          )
        ) === true
      )

    context.publicKeyDeliveryToken = publicKeyDeliveryToken
    const state: TransactionEventDeliveryState = {
      context,
      ...inputs,
      deleteEmptyStagedQueue: false,
      deliveryAttemptedByThisInvocation: false,
      deliveryPending: false,
      predecessorReconciliationReady: true,
      predecessorSettlement: undefined,
      get publicKeyDeliveryToken () {
        return context.publicKeyDeliveryToken
      },
      set publicKeyDeliveryToken (value) {
        context.publicKeyDeliveryToken = value
      },
      queueSnapshotRestored: false,
      stagedEvent: undefined,
      transactionEventQueueSnapshot:
        eventType === OCPP20TransactionEventEnumType.Ended
          ? captureTransactionEventQueueSnapshot(connectorStatus)
          : undefined,
      transactionEventRequest,
    }
    if (state.transactionEventQueueSnapshot != null) {
      context.endedPredecessors?.onStaging?.(() =>
        OCPP20ServiceUtils.restorePreDurableTransactionEventQueue(state)
      )
    }
    return state
  }

  private static decrementPendingTransactionEventDelivery (
    connectorStatus: ConnectorStatus,
    transactionId: string
  ): void {
    const counts = OCPP20ServiceUtils.pendingTransactionEventDeliveryCounts.get(connectorStatus)
    if (counts == null) return
    const remaining = (counts.get(transactionId) ?? 0) - 1
    if (remaining > 0) {
      counts.set(transactionId, remaining)
    } else {
      counts.delete(transactionId)
      if (isEmpty(counts)) {
        OCPP20ServiceUtils.pendingTransactionEventDeliveryCounts.delete(connectorStatus)
      }
    }
  }

  private static deferTransactionEventAfterPredecessorDrain (
    state: TransactionEventDeliveryState,
    queuedEventsBeforeRequest: ReadonlySet<QueuedTransactionEvent>
  ): boolean {
    const { chargingStation, connectorId, connectorStatus, evseId } = state.context
    if (
      connectorStatus.transactionEventQueue?.some(queuedEvent =>
        queuedEventsBeforeRequest.has(queuedEvent)
      ) === true ||
      !chargingStation.isWebSocketConnectionOpened() ||
      !chargingStation.inAcceptedState()
    ) {
      if (state.stagedEvent == null) {
        OCPP20ServiceUtils.enqueueTransactionEvent(
          chargingStation,
          connectorStatus,
          state.transactionEventRequest,
          {
            markOffline: state.transactionEventRequest.offline === true,
            ownerConnectorId: connectorId,
            ownerEvseId: evseId ?? connectorId,
            publicKeyDeliveryToken: state.publicKeyDeliveryToken,
          }
        )
      }
      retainPublicKeyDelivery(state.publicKeyDeliveryToken)
      return true
    }
    return false
  }

  private static deferUnreconciledTransactionEvent (
    state: TransactionEventDeliveryState,
    stagedEvent: QueuedTransactionEvent
  ): boolean {
    if (!state.predecessorReconciliationReady || isTransactionEventQueueBlocked(stagedEvent)) {
      setTransactionEventQueueStaged(state.context.connectorStatus, stagedEvent, false)
      return true
    }
    return false
  }

  private static async delayBeforeBuiltTransactionEventRetry (
    retryIntervalMs: number,
    attempt: number,
    error: unknown,
    retryTally: BuiltTransactionEventRetryTally,
    lifecycleAbortSignal?: AbortSignal,
    deliveryIsCurrent?: () => boolean
  ): Promise<void> {
    const retryDelayMs = clampToSafeTimerValue(retryIntervalMs * attempt)
    try {
      if (lifecycleAbortSignal == null) {
        await sleep(retryDelayMs) // NOSONAR -- sequential by design
      } else {
        await interruptibleSleep(retryDelayMs, lifecycleAbortSignal) // NOSONAR -- sequential by design
      }
    } catch {
      throw new TransactionEventDeliveryError(
        'aborted',
        error,
        retryTally.hadConfirmedRejectedAttempt && !retryTally.hadAmbiguousSentAttempt,
        !retryTally.hadConfirmedRejectedAttempt && !retryTally.hadAmbiguousSentAttempt
      )
    }
    if (isAbortSignalAborted(lifecycleAbortSignal) || deliveryIsCurrent?.() === false) {
      throw new TransactionEventDeliveryError(
        'aborted',
        error,
        retryTally.hadConfirmedRejectedAttempt && !retryTally.hadAmbiguousSentAttempt,
        !retryTally.hadConfirmedRejectedAttempt && !retryTally.hadAmbiguousSentAttempt
      )
    }
  }

  private static async deliverEagerTransactionEvent (
    context: SendTransactionEventContext
  ): Promise<OCPP20TransactionEventResponse> {
    const {
      chargingStation,
      connectorId,
      connectorStatus,
      eventType,
      evseId,
      options,
      transactionId,
      triggerReason,
    } = context
    if (
      eventType !== OCPP20TransactionEventEnumType.Updated ||
      context.transactionMeterValueDelivery == null
    ) {
      throw new BaseError('Only metered TransactionEvent(Updated) may be queued eagerly')
    }
    const eagerDelivery = context.transactionMeterValueDelivery
    const previousSeqNo = connectorStatus.transactionSeqNo
    const previousEvseSent = connectorStatus.transactionEvseSent
    const previousIdTokenSent = connectorStatus.transactionIdTokenSent
    try {
      const webSocketOpen = chargingStation.isWebSocketConnectionOpened()
      const transactionEventRequest = buildTransactionEvent(chargingStation, {
        connectorId,
        eventType,
        transactionId,
        ...options,
        triggerReason,
        ...(!webSocketOpen && { offline: true }),
      })
      context.publicKeyDeliveryToken =
        transferPublicKeyDelivery(context.publicKeyDeliveryToken, transactionEventRequest) ??
        claimPublicKeyDelivery(
          connectorStatus,
          transactionId,
          transactionEventRequest,
          transactionEventRequest.meterValue?.some(meterValue =>
            meterValue.sampledValue.some(sampledValue =>
              isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
            )
          ) === true
        )
      const queuedEvent = OCPP20ServiceUtils.enqueueTransactionEvent(
        chargingStation,
        connectorStatus,
        transactionEventRequest,
        {
          markOffline: transactionEventRequest.offline === true,
          ownerConnectorId: connectorId,
          ownerEvseId: evseId ?? connectorId,
          publicKeyDeliveryToken: context.publicKeyDeliveryToken,
        }
      )
      if (queuedEvent == null) {
        throw new TransactionEventQueueCapacityError()
      }
      OCPP20ServiceUtils.transactionMeterValueDeliveries.set(queuedEvent, eagerDelivery)
      const settlement = eagerDelivery.waitForSettlement()
      eagerDelivery.markBuffered()
      context.transactionMeterValueDelivery = undefined
      retainPublicKeyDelivery(context.publicKeyDeliveryToken)
      if (webSocketOpen && chargingStation.inAcceptedState()) {
        OCPP20ServiceUtils.scheduleTransactionEventQueueDrain(
          chargingStation,
          connectorId,
          connectorStatus,
          evseId
        )
        await settlement
      }
      return { idTokenInfo: undefined }
    } catch (error: unknown) {
      OCPP20ServiceUtils.rollbackEagerTransactionEvent(
        context,
        eagerDelivery,
        previousSeqNo,
        previousEvseSent,
        previousIdTokenSent
      )
      throw error
    }
  }

  private static async deliverPreparedTransactionEvent (
    state: TransactionEventDeliveryState
  ): Promise<OCPP20TransactionEventResponse> {
    const {
      chargingStation,
      connectorId,
      connectorStatus,
      evseId,
      requestParams,
      terminalDeliveryIsCurrent,
    } = state.context
    if (state.predecessorSettlement != null && state.stagedEvent != null) {
      if (!chargingStation.isStopping()) {
        const aborted = Promise.withResolvers<undefined>()
        const onAbort = (): void => {
          aborted.resolve(undefined)
        }
        state.lifecycleAbortSignal.addEventListener('abort', onAbort, { once: true })
        await Promise.race([state.predecessorSettlement, aborted.promise])
        state.lifecycleAbortSignal.removeEventListener('abort', onAbort)
      }
      OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
      if (OCPP20ServiceUtils.deferUnreconciledTransactionEvent(state, state.stagedEvent)) {
        return { idTokenInfo: undefined }
      }
    }
    OCPP20ServiceUtils.assertTransactionEventLifecycleIsCurrent(state, true)
    const queuedEventsBeforeRequest = new Set(
      (connectorStatus.transactionEventQueue ?? []).filter(
        queuedEvent =>
          queuedEvent.request.transactionInfo.transactionId !== state.context.transactionId ||
          queuedEvent.seqNo < state.transactionEventRequest.seqNo
      )
    )
    try {
      if (!isEmpty(queuedEventsBeforeRequest)) {
        await OCPP20ServiceUtils.drainQueuedTransactionEvents(
          chargingStation,
          connectorId,
          connectorStatus,
          state.lifecycleAbortSignal,
          evseId,
          queuedEventsBeforeRequest
        )
        OCPP20ServiceUtils.finishTransactionEventPredecessorDrain(state)
      }
      if (
        OCPP20ServiceUtils.deferTransactionEventAfterPredecessorDrain(
          state,
          queuedEventsBeforeRequest
        )
      ) {
        return { idTokenInfo: undefined }
      }
      if (OCPP20ServiceUtils.discardStaleTransactionEvent(state)) return { idTokenInfo: undefined }
      OCPP20ServiceUtils.finalizeStagedEndedTransactionEventCoverage(state)
      OCPP20ServiceUtils.ensureTransactionEventStagedForDelivery(state)
      OCPP20ServiceUtils.prepareTransactionEventDeliveryAttempt(state)
      if (state.deliveryAttemptedByThisInvocation) {
        try {
          await chargingStation.persistTransactionEventQueues()
        } catch (error: unknown) {
          throw new TransactionEventDeliveryError('write-ahead-failed', error, false, true)
        }
        OCPP20ServiceUtils.finishTransactionEventDeliveryWriteAhead(state)
      }
      OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
      const response = await OCPP20ServiceUtils.sendBuiltTransactionEvent(
        chargingStation,
        state.transactionEventRequest,
        {
          ...requestParams,
          onError: (error, isCallError) => {
            requestParams?.onError?.(error, isCallError)
          },
          onMessageSent: requestParams?.onMessageSent,
          onResponseReceived: () => {
            OCPP20ServiceUtils.finishPendingTransactionEventDelivery(state)
            requestParams?.onResponseReceived?.()
          },
          skipBufferingOnError: true,
        },
        state.lifecycleAbortSignal,
        terminalDeliveryIsCurrent
      )
      OCPP20ServiceUtils.completeTransactionEventDelivery(state)
      return response
    } catch (error) {
      return await OCPP20ServiceUtils.handleTransactionEventDeliveryFailure(error, state)
    } finally {
      OCPP20ServiceUtils.releaseTransactionEventDeliveryStaging(state)
    }
  }

  private static async deliverQueuedTransactionEvent (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queue: QueuedTransactionEvent[],
    queuedEvent: QueuedTransactionEvent,
    eventConnectorId: number,
    eventEvseId: number | undefined,
    responseTimeoutMs: number,
    deliveryAttempt: QueuedTransactionEventDeliveryAttempt,
    drainState: QueuedTransactionEventDrainState,
    lifecycleAbortSignal?: AbortSignal
  ): Promise<boolean> {
    if (
      requiresEndedMeterValuesWriteAheadRebuild(queuedEvent) &&
      !(await OCPP20ServiceUtils.rebuildQueuedEndedMeterValuesWriteAhead(
        chargingStation,
        connectorStatus,
        queuedEvent,
        eventConnectorId,
        eventEvseId,
        lifecycleAbortSignal
      ))
    ) {
      return true
    }
    deliveryAttempt.publicKeyDeliveryToken = claimPublicKeyDelivery(
      connectorStatus,
      queuedEvent.request.transactionInfo.transactionId,
      queuedEvent.request,
      queuedTransactionEventHasRawSignedMeterValuePublicKey(queuedEvent)
    )
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.sendQueuedTransactionEvents: Sending queued event with seqNo=${queuedEvent.seqNo.toString()}`
    )
    deliveryAttempt.attempted = markTransactionEventQueueDeliveryAttempted(
      connectorStatus,
      queuedEvent
    )
    if (deliveryAttempt.attempted) {
      try {
        await chargingStation.persistTransactionEventQueues()
      } catch (error: unknown) {
        throw new TransactionEventDeliveryError('write-ahead-failed', error, false, true)
      }
      if (!OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
        return true
      }
    }
    await OCPP20ServiceUtils.sendQueuedTransactionEventInFlight(
      chargingStation,
      connectorStatus,
      queuedEvent,
      eventConnectorId,
      eventEvseId,
      responseTimeoutMs,
      deliveryAttempt,
      lifecycleAbortSignal
    )
    return OCPP20ServiceUtils.settleDeliveredQueuedTransactionEvent(
      chargingStation,
      connectorStatus,
      queue,
      queuedEvent,
      eventConnectorId,
      eventEvseId,
      deliveryAttempt,
      drainState,
      lifecycleAbortSignal
    )
  }

  private static discardStaleTransactionEvent (state: TransactionEventDeliveryState): boolean {
    const { chargingStation, connectorStatus, eventType, transactionId } = state.context
    if (
      state.transactionOwnedWhenQueued &&
      eventType !== OCPP20TransactionEventEnumType.Started &&
      connectorStatus.transactionId?.toString() !== transactionId
    ) {
      OCPP20ServiceUtils.removeStagedTransactionEvent(state)
      OCPP20ServiceUtils.transferRejectedTransactionEventPublicKey(
        connectorStatus,
        state.transactionEventRequest,
        state.publicKeyDeliveryToken
      )
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Dropping stale ${eventType} for transaction ${transactionId}`
      )
      return true
    }
    return false
  }

  private static async drainQueuedTransactionEvents (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    lifecycleAbortSignal?: AbortSignal,
    evseId?: number,
    eligibleEvents?: ReadonlySet<QueuedTransactionEvent>
  ): Promise<void> {
    const queue: QueuedTransactionEvent[] = connectorStatus.transactionEventQueue ?? []
    if (!isNotEmptyArray<QueuedTransactionEvent>(queue)) return
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.sendQueuedTransactionEvents: Sending ${queue.length.toString()} queued TransactionEvents for connector ${connectorId.toString()}`
    )
    const responseTimeoutMs = OCPP20ServiceUtils.readVariableAsIntervalMs(
      chargingStation,
      OCPP20ComponentName.OCPPCommCtrlr,
      OCPP20RequiredVariableName.MessageTimeout,
      Constants.DEFAULT_MESSAGE_TIMEOUT_SECONDS,
      'Default'
    )
    const drainState: QueuedTransactionEventDrainState = { queueChanged: false }
    while (isNotEmptyArray<QueuedTransactionEvent>(queue)) {
      if (!OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
        break
      }
      const queuedEvent = queue[0]
      const eventConnectorId = queuedEvent.ownerConnectorId ?? connectorId
      const eventEvseId = queuedEvent.ownerEvseId ?? evseId
      if (
        isQueuedTransactionEventDeliveryBlocked(queuedEvent) ||
        !isQueuedTransactionEventDeliveryEligible(queuedEvent, eligibleEvents)
      ) {
        break
      }
      OCPP20ServiceUtils.restoreExhaustedStartedTransactionIfNeeded(
        chargingStation,
        connectorStatus,
        queuedEvent,
        eventConnectorId,
        eventEvseId
      )
      const deliveryAttempt: QueuedTransactionEventDeliveryAttempt = {
        attempted: false,
        publicKeyDeliveryToken: undefined,
      }
      try {
        if (
          await OCPP20ServiceUtils.deliverQueuedTransactionEvent(
            chargingStation,
            connectorStatus,
            queue,
            queuedEvent,
            eventConnectorId,
            eventEvseId,
            responseTimeoutMs,
            deliveryAttempt,
            drainState,
            lifecycleAbortSignal
          )
        ) {
          break
        }
      } catch (error) {
        if (
          await OCPP20ServiceUtils.recoverQueuedTransactionEventDelivery(
            chargingStation,
            connectorStatus,
            queue,
            queuedEvent,
            eventConnectorId,
            eventEvseId,
            deliveryAttempt,
            drainState,
            error,
            lifecycleAbortSignal
          )
        ) {
          break
        }
      }
    }
    if (drainState.queueChanged) {
      OCPP20ServiceUtils.saveQueuedTransactionEventQueuesIfLifecycleCurrent(
        chargingStation,
        lifecycleAbortSignal
      )
    }
  }

  private static dropNonBufferedTransactionEvent (
    context: SendTransactionEventContext,
    canSend: boolean,
    publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
  ): boolean {
    if (canSend || context.requestParams?.skipBufferingOnError !== true) return false
    logger.debug(
      `${context.chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Dropping non-buffered TransactionEvent while the station cannot send transaction messages`
    )
    releasePublicKeyDelivery(publicKeyDeliveryToken)
    return true
  }

  private static emitClockAlignedMeterValuesForEvse (
    context: ClockAlignedMeterValuesSweepContext,
    evseId: number,
    evseStatus: EvseStatus
  ): void {
    const state = OCPP20ServiceUtils.prepareClockAlignedEvseSweepState(context, evseId, evseStatus)
    OCPP20ServiceUtils.advanceSharedOwnerTransactionEnergy(context, state)
    for (const [connectorId, connectorStatus] of state.connectorsInBuildOrder) {
      OCPP20ServiceUtils.processClockAlignedConnector(context, state, connectorId, connectorStatus)
    }
    OCPP20ServiceUtils.queueClockAlignedEvseMeterValuesRequest(context, state)
  }

  /**
   * Appends a TransactionEvent to the connector queue, trimming it to the
   * byte/count budget when full. `options.markOffline` annotates the request.
   * @param chargingStation - Target charging station.
   * @param connectorStatus - Connector whose queue is updated.
   * @param request - TransactionEvent request to enqueue.
   * @param options - Queue projection knobs.
   * @param options.markOffline - Mark the request as emitted while offline.
   * @param options.meterValuePredecessorsPending - Keep the queued update pending until its predecessors drain.
   * @param options.ownerConnectorId - Connector id of the queue owner.
   * @param options.ownerEvseId - EVSE id of the queue owner (defaults to the connector id).
   * @param options.publicKeyDeliveryToken - Public-key delivery token to attach to the queued event.
   * @returns The enqueued event, or undefined when the queue is full and the event is dropped.
   */
  private static enqueueTransactionEvent (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    request: OCPP20TransactionEventRequest,
    options: {
      markOffline?: boolean
      meterValuePredecessorsPending?: boolean
      ownerConnectorId?: number
      ownerEvseId?: number
      publicKeyDeliveryToken?: PublicKeyDeliveryToken
    } = {}
  ): QueuedTransactionEvent | undefined {
    const {
      markOffline = false,
      meterValuePredecessorsPending = false,
      ownerConnectorId = 1,
      ownerEvseId = ownerConnectorId,
      publicKeyDeliveryToken,
    } = options
    if (markOffline) request.offline = true
    const isUpdatedEvent = request.eventType === OCPP20TransactionEventEnumType.Updated
    const queuedEvent = OCPP20ServiceUtils.buildQueuedTransactionEvent(
      connectorStatus,
      request,
      meterValuePredecessorsPending,
      ownerConnectorId,
      ownerEvseId
    )
    const result = enqueueBoundedTransactionEvent(connectorStatus, queuedEvent)
    if (!result.inserted) {
      if (isUpdatedEvent) {
        restoreRejectedTransactionEventIntervalCarry(connectorStatus, queuedEvent)
        OCPP20ServiceUtils.transferRejectedTransactionEventPublicKey(
          connectorStatus,
          request,
          publicKeyDeliveryToken,
          false
        )
      }
      if (result.changed) chargingStation.saveTransactionEventQueues()
      if (result.capacityRejected === true) throw new TransactionEventQueueCapacityError()
      return undefined
    }
    OCPP20ServiceUtils.trackTransactionEventQueueSaturation(
      chargingStation,
      connectorStatus,
      result
    )
    for (const removedEvent of result.removedEvents) {
      OCPP20ServiceUtils.settleQueuedTransactionMeterValueDelivery(removedEvent, true)
    }
    chargingStation.saveTransactionEventQueues(isUpdatedEvent)
    return queuedEvent
  }

  private static ensureTerminalDeliveryIsCurrent (
    terminalDeliveryIsCurrent: (() => boolean) | undefined,
    definitelyUnsent = true
  ): void {
    if (terminalDeliveryIsCurrent?.() !== false) return
    throw new TransactionEventDeliveryError(
      'aborted',
      new OCPPError(
        ErrorType.GENERIC_ERROR,
        'TransactionEvent terminal operation was cancelled',
        OCPP20RequestCommand.TRANSACTION_EVENT
      ),
      false,
      definitelyUnsent
    )
  }

  private static ensureTransactionEventStagedForDelivery (
    state: TransactionEventDeliveryState
  ): void {
    const { chargingStation, connectorId, connectorStatus, evseId } = state.context
    if (!state.isReservedTriggeredDelivery && state.stagedEvent == null) {
      state.deleteEmptyStagedQueue = connectorStatus.transactionEventQueue == null
      OCPP20ServiceUtils.enqueueTransactionEvent(
        chargingStation,
        connectorStatus,
        state.transactionEventRequest,
        {
          ownerConnectorId: connectorId,
          ownerEvseId: evseId ?? connectorId,
          publicKeyDeliveryToken: state.publicKeyDeliveryToken,
        }
      )
      state.stagedEvent = connectorStatus.transactionEventQueue?.find(
        queuedEvent => queuedEvent.request === state.transactionEventRequest
      )
      if (state.stagedEvent == null) {
        throw new OCPPError(
          ErrorType.INTERNAL_ERROR,
          'TransactionEvent could not be staged before delivery',
          OCPP20RequestCommand.TRANSACTION_EVENT
        )
      }
      setTransactionEventQueueStaged(connectorStatus, state.stagedEvent, true)
    }
  }

  private static finalizeEndedIntervalEnergyCoverage (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    request: OCPP20TransactionEventRequest,
    queuedEvent: QueuedTransactionEvent
  ): void {
    const existingMeterValues = request.meterValue
    const existingCoverage =
      existingMeterValues == null
        ? undefined
        : OCPP20ServiceUtils.endedIntervalEnergyCoverages.get(existingMeterValues)
    const extendedCoverage = buildEndedIntervalEnergyCoverage(
      connectorStatus,
      [],
      0,
      existingCoverage
    )
    if (extendedCoverage.recoveryEnergyWh <= 0) {
      if (existingMeterValues != null) {
        OCPP20ServiceUtils.endedIntervalEnergyCoverages.set(existingMeterValues, extendedCoverage)
      }
      return
    }
    if (isEndedIntervalRecoverySigningRequired(chargingStation)) {
      if (!hasSignedTerminalImportRegister(existingMeterValues)) {
        throw new TransactionEventSignedEvidenceError()
      }
      if (existingMeterValues != null) {
        OCPP20ServiceUtils.endedIntervalEnergyCoverages.set(existingMeterValues, extendedCoverage)
      }
      return
    }

    const recoverySample: OCPP20SampledValue = {
      context: OCPP20ReadingContextEnumType.TRANSACTION_END,
      location: OCPP20LocationEnumType.Outlet,
      measurand: OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL,
      unitOfMeasure: { unit: OCPP20UnitEnumType.WATT_HOUR },
      value: extendedCoverage.recoveryEnergyWh,
    }
    const nextMeterValues: OCPP20MeterValue[] = [
      ...(existingMeterValues ?? []),
      { sampledValue: [recoverySample], timestamp: request.timestamp },
    ]
    const candidateEvent: QueuedTransactionEvent = {
      ...queuedEvent,
      request: { ...request, meterValue: nextMeterValues },
    }
    const candidateQueue = (connectorStatus.transactionEventQueue ?? []).map(event =>
      event === queuedEvent ? candidateEvent : event
    )
    if (
      candidateQueue.length > Constants.MAX_TRANSACTION_EVENT_QUEUE_LENGTH ||
      getTransactionEventQueueBytes(candidateQueue) > Constants.MAX_TRANSACTION_EVENT_QUEUE_BYTES
    ) {
      throw new TransactionEventQueueCapacityError()
    }
    request.meterValue = nextMeterValues
    OCPP20ServiceUtils.endedIntervalEnergyCoverages.set(nextMeterValues, extendedCoverage)
    invalidateTransactionEventQueueAccounting(connectorStatus)
  }

  private static finalizeStagedEndedTransactionEventCoverage (
    state: TransactionEventDeliveryState
  ): void {
    const { chargingStation, connectorStatus, eventType } = state.context
    if (eventType === OCPP20TransactionEventEnumType.Ended && state.stagedEvent != null) {
      OCPP20ServiceUtils.finalizeEndedIntervalEnergyCoverage(
        chargingStation,
        connectorStatus,
        state.transactionEventRequest,
        state.stagedEvent
      )
    }
  }

  private static finalizeTransactionStart (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus | undefined,
    response: OCPP20TransactionEventResponse,
    idTag?: string
  ): boolean {
    const accepted =
      response.idTokenInfo == null ||
      response.idTokenInfo.status === OCPP20AuthorizationStatusEnumType.Accepted
    if (
      accepted &&
      chargingStation.started &&
      !OCPP20ServiceUtils.isChargingStationStopping(chargingStation) &&
      connectorStatus != null &&
      connectorStatus.transactionStarted !== true
    ) {
      const evseId = chargingStation.getEvseIdByConnectorId(connectorId)
      connectorStatus.transactionStarted = true
      connectorStatus.transactionPending = false
      connectorStatus.transactionIdTag ??= idTag
      connectorStatus.transactionStart ??= new Date()
      connectorStatus.transactionEnergyActiveImportRegisterValue ??= 0
      connectorStatus.locked = true
      connectorStatus.status = OCPP20ConnectorStatusEnumType.Occupied
      OCPP20ServiceUtils.startUpdatedMeterValues(
        chargingStation,
        connectorId,
        OCPP20ServiceUtils.getTxUpdatedInterval(chargingStation),
        evseId
      )
      OCPP20ServiceUtils.startEndedMeterValues(
        chargingStation,
        connectorId,
        OCPP20ServiceUtils.getTxEndedInterval(chargingStation),
        evseId
      )
    }
    return accepted
  }

  /**
   * @param remainingEvents - Queued events of the rejected transaction
   * @param transactionId - Transaction the retained copy belongs to
   * @returns Queued copy of the public key for the transaction, if any
   */
  private static findRetainedPublicKeyCarrier (
    remainingEvents: QueuedTransactionEvent[],
    transactionId: string
  ): OCPP20TransactionEventRequest | undefined {
    return remainingEvents.find(queuedEvent =>
      queuedTransactionEventHasPublicKey(queuedEvent, transactionId)
    )?.request
  }

  private static finishClockAlignedConnector (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    options: {
      connectorId: number
      connectorStatus: ConnectorStatus
      dcEfficiency: number
      meterValue: OCPP20MeterValue
      stationAlignedPhysicalIntervalEnergyWh: number | undefined
      transactionId: number | string | undefined
      transactionIntervalCarryBeforeBuild: number
      transactionMeterValueDelivery: TransactionMeterValueDelivery | undefined
      transactionRegisterBeforeBuild: number
    }
  ): void {
    const { chargingStation, pendingRequests, responseTimeoutMs, timestamp } = context
    const { evseId, evseStatus } = state
    const { connectorId, connectorStatus, transactionId } = options
    if (
      evseId !== 0 &&
      !isNotEmptyArray(evseStatus.MeterValues) &&
      isNotEmptyArray(connectorStatus.MeterValues)
    ) {
      state.sampledValueTemplates.push(...connectorStatus.MeterValues)
    }
    if (evseId !== 0) {
      OCPP20ServiceUtils.recordEvseStationMeterValueContribution(context, state, {
        connectorId,
        connectorStatus,
        dcEfficiency: options.dcEfficiency,
        meterValue: options.meterValue,
        stationAlignedPhysicalIntervalEnergyWh: options.stationAlignedPhysicalIntervalEnergyWh,
        transactionAlignedIntervalEnergyWh:
          options.transactionIntervalCarryBeforeBuild +
          Math.max(
            0,
            (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) -
              options.transactionRegisterBeforeBuild
          ),
        transactionId,
      })
    }
    if (transactionId != null) {
      if (!state.suppressEvseEmission) {
        pendingRequests.push({
          evseId,
          send: () =>
            OCPP20ServiceUtils.sendTransactionEvent(chargingStation, {
              connectorId,
              eventOptions: { evseId, meterValue: [options.meterValue], timestamp },
              eventType: OCPP20TransactionEventEnumType.Updated,
              queueBeforeDelivery: true,
              requestParams: {
                responseTimeoutMs,
                skipBufferingOnError: false,
                throwError: true,
              },
              transactionId: transactionId.toString(),
              transactionMeterValueDelivery: options.transactionMeterValueDelivery,
              triggerReason: OCPP20TriggerReasonEnumType.MeterValueClock,
            })
              .then(() => undefined)
              .catch((error: unknown) => {
                logger.error(
                  `${chargingStation.logPrefix()} ${moduleName}.emitClockAlignedMeterValues: Error sending clock-aligned '${OCPP20RequestCommand.TRANSACTION_EVENT}':`,
                  error
                )
                if (error instanceof TransactionEventQueueCapacityError) throw error
              }),
        })
      }
    } else {
      state.idleMeterConnectorId ??= connectorId
      state.meterValues.push(options.meterValue)
    }
  }

  private static finishOnlineEndedTransactionEventPersistence (
    state: TransactionEventDeliveryState,
    stagedEvent: QueuedTransactionEvent
  ): void {
    const { endedPredecessors, terminalDeliveryIsCurrent } = state.context
    OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    endedPredecessors?.onPersisted?.(stagedEvent)
    OCPP20ServiceUtils.assertTransactionEventLifecycleIsCurrent(state, true)
  }

  private static finishPendingTransactionEventDelivery (state: TransactionEventDeliveryState): void {
    const { connectorStatus, transactionId } = state.context
    if (!state.deliveryPending) return
    state.deliveryPending = false
    OCPP20ServiceUtils.decrementPendingTransactionEventDelivery(connectorStatus, transactionId)
  }

  private static finishRetainedTransactionEventDelivery (
    failure: TransactionEventDeliveryFailureContext,
    stagedEvent: QueuedTransactionEvent,
    error: TransactionEventDeliveryError,
    definitelyUnsent: boolean
  ): void {
    const { chargingStation, connectorId, connectorStatus, evseId } = failure.context
    if (definitelyUnsent) {
      if (
        error.outcome === 'write-ahead-failed' &&
        chargingStation.isWebSocketConnectionOpened() &&
        chargingStation.inAcceptedState()
      ) {
        OCPP20ServiceUtils.scheduleTransactionEventQueueDrain(
          chargingStation,
          connectorId,
          connectorStatus,
          evseId
        )
      }
    } else {
      setTransactionEventQueueStaged(connectorStatus, stagedEvent, false)
      chargingStation.saveTransactionEventQueues()
    }
    retainPublicKeyDelivery(failure.publicKeyDeliveryToken)
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Delivery interrupted, retaining TransactionEvent with seqNo=${failure.transactionEventRequest.seqNo.toString()} for replay`
    )
  }

  private static finishTransactionEventDeliveryWriteAhead (
    state: TransactionEventDeliveryState
  ): void {
    const { connectorStatus, eventType, terminalDeliveryIsCurrent } = state.context
    OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    OCPP20ServiceUtils.assertTransactionEventLifecycleIsCurrent(state)
    if (eventType === OCPP20TransactionEventEnumType.Ended) {
      OCPP20ServiceUtils.consumeEndedIntervalEnergyCarry(
        connectorStatus,
        state.transactionEventRequest.meterValue
      )
    }
  }

  private static finishTransactionEventPredecessorDrain (
    state: TransactionEventDeliveryState
  ): void {
    const { chargingStation, connectorStatus, terminalDeliveryIsCurrent } = state.context
    OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    if (
      !OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, state.lifecycleAbortSignal)
    ) {
      OCPP20ServiceUtils.preserveDiscardedUpdatedIntervalEnergy(
        connectorStatus,
        state.transactionEventRequest
      )
      releasePublicKeyDelivery(state.publicKeyDeliveryToken)
      throw new TransactionEventDeliveryError(
        'aborted',
        new BaseError('TransactionEvent lifecycle generation was sealed')
      )
    }
  }

  private static finishTransactionEventPredecessorSettlement (
    state: TransactionEventDeliveryState,
    queuedEvent: QueuedTransactionEvent
  ): void {
    const { chargingStation, connectorId, connectorStatus, evseId } = state.context
    unblockTransactionEventQueueEntry(queuedEvent)
    if (connectorStatus.transactionEventQueue?.includes(queuedEvent) !== true) return
    if (!state.predecessorReconciliationReady) {
      setTransactionEventQueueStaged(connectorStatus, queuedEvent, false)
    }
    if (
      chargingStation.started &&
      !chargingStation.isStopping() &&
      chargingStation.isWebSocketConnectionOpened() &&
      chargingStation.inAcceptedState()
    ) {
      OCPP20ServiceUtils.scheduleTransactionEventQueueDrain(
        chargingStation,
        connectorId,
        connectorStatus,
        evseId
      )
    }
  }

  private static finishUnavailableEndedTransactionEventPersistence (
    state: TransactionEventDeliveryState,
    queuedEvent: QueuedTransactionEvent | undefined
  ): void {
    const { connectorStatus, endedPredecessors, terminalDeliveryIsCurrent } = state.context
    OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    OCPP20ServiceUtils.assertTransactionEventLifecycleIsCurrent(state, true)
    if (queuedEvent != null) {
      endedPredecessors?.onPersisted?.(queuedEvent)
      setTransactionEventQueueStaged(connectorStatus, queuedEvent, false)
    }
  }

  private static getRepresentedEndedIntervalEnergyWh (
    chargingStation: ChargingStation,
    meterValues: readonly OCPP20MeterValue[] | undefined,
    evseId?: number
  ): number {
    if (meterValues == null) return 0
    const inletToOutputEfficiency = resolveInletToOutputEfficiency(
      chargingStation.stationInfo?.currentOutType,
      chargingStation.stationInfo?.conversionEfficiency,
      evseId
    )
    let representedEnergyWh = 0
    for (const meterValue of meterValues) {
      const hasTransactionBeginSample = meterValue.sampledValue.some(
        sampledValue => sampledValue.context === OCPP20ReadingContextEnumType.TRANSACTION_BEGIN
      )
      const representedMeterValue = hasTransactionBeginSample
        ? {
            sampledValue: meterValue.sampledValue.filter(
              sampledValue =>
                sampledValue.context !== OCPP20ReadingContextEnumType.TRANSACTION_BEGIN
            ),
          }
        : meterValue
      representedEnergyWh += getRepresentedTransactionIntervalEnergyWh(
        representedMeterValue,
        chargingStation.getNumberOfPhases(),
        inletToOutputEfficiency
      )
    }
    return representedEnergyWh
  }

  private static getTransactionEventConnectorStatus (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId: number | undefined
  ): ConnectorStatus {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    if (connectorStatus == null) {
      const errorMsg = `Cannot find connector status for connector ${connectorId.toString()}`
      logger.error(`${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: ${errorMsg}`)
      throw new OCPPError(ErrorType.PROPERTY_CONSTRAINT_VIOLATION, errorMsg)
    }
    return connectorStatus
  }

  private static async handleBuiltTransactionEventSendFailure (
    chargingStation: ChargingStation,
    error: unknown,
    sendState: BuiltTransactionEventSendState,
    retryContext: BuiltTransactionEventRetryContext
  ): Promise<void> {
    const {
      attempt,
      deliveryIsCurrent,
      lifecycleAbortSignal,
      maximumAttempts,
      retryIntervalMs,
      retryTally,
    } = retryContext
    if (sendState.confirmedRejected) retryTally.hadConfirmedRejectedAttempt = true
    const webSocketOpen = chargingStation.isWebSocketConnectionOpened()
    const stationAccepted = chargingStation.inAcceptedState()
    if (sendState.responseReceived) {
      throw new TransactionEventDeliveryError('response-handling-failed', error)
    }
    const interruptedConfirmedRejected =
      retryTally.hadConfirmedRejectedAttempt &&
      !retryTally.hadAmbiguousSentAttempt &&
      !sendState.transportErrorAmbiguous
    const interruptedDefinitelyUnsent =
      !sendState.sent &&
      !sendState.transportErrorAmbiguous &&
      !retryTally.hadConfirmedRejectedAttempt &&
      !retryTally.hadAmbiguousSentAttempt
    if (
      isAbortSignalAborted(lifecycleAbortSignal) ||
      deliveryIsCurrent?.() === false ||
      OCPP20ServiceUtils.isChargingStationStopping(chargingStation)
    ) {
      throw new TransactionEventDeliveryError(
        'aborted',
        error,
        interruptedConfirmedRejected,
        interruptedDefinitelyUnsent
      )
    }
    if (!webSocketOpen || !stationAccepted) {
      throw new TransactionEventDeliveryError(
        'offline',
        error,
        interruptedConfirmedRejected,
        interruptedDefinitelyUnsent
      )
    }
    if (
      !sendState.sent &&
      !sendState.transportErrorReported &&
      !sendState.confirmedRejected &&
      !retryTally.hadAmbiguousSentAttempt &&
      !retryTally.hadConfirmedRejectedAttempt
    ) {
      throw new TransactionEventDeliveryError('pre-send-failed', error, false, true)
    }
    if (sendState.transportErrorAmbiguous || (sendState.sent && !sendState.confirmedRejected)) {
      retryTally.hadAmbiguousSentAttempt = true
    }
    if (attempt >= maximumAttempts) {
      const confirmedRejected =
        retryTally.hadConfirmedRejectedAttempt && !retryTally.hadAmbiguousSentAttempt
      const definitelyUnsent =
        sendState.transportErrorReported &&
        !sendState.transportErrorAmbiguous &&
        !retryTally.hadAmbiguousSentAttempt &&
        !retryTally.hadConfirmedRejectedAttempt &&
        !sendState.sent
      throw new TransactionEventDeliveryError(
        'exhausted',
        error,
        confirmedRejected,
        definitelyUnsent
      )
    }
    await OCPP20ServiceUtils.delayBeforeBuiltTransactionEventRetry(
      retryIntervalMs,
      attempt,
      error,
      retryTally,
      lifecycleAbortSignal,
      deliveryIsCurrent
    )
  }

  private static handleClockAlignedSendFailure (
    chargingStation: ChargingStation,
    sendState: ClockAlignedMeterValuesSendState,
    pending: PendingClockAlignedMeterValuesRequest,
    responseState: ClockAlignedRequestResponseState,
    lifecycleAbortSignal: AbortSignal,
    restorePending: (failed: PendingClockAlignedMeterValuesRequest) => void,
    hasLaterPending: boolean
  ): void {
    const unclassifiedCancellation =
      !responseState.transportErrorClassified &&
      (lifecycleAbortSignal.aborted ||
        !chargingStation.isWebSocketConnectionOpened() ||
        OCPP20ServiceUtils.isChargingStationStopping(chargingStation)) &&
      !responseState.confirmedRejected
    const definitelyNotDelivered =
      !responseState.received &&
      !unclassifiedCancellation &&
      (responseState.confirmedRejected ||
        (!responseState.sent && !responseState.transportErrorAmbiguous))
    if (definitelyNotDelivered) {
      if (hasLaterPending) {
        restorePending(pending)
      } else {
        settlePendingClockAlignedRequest(chargingStation, sendState, pending, true)
      }
    } else {
      settlePendingClockAlignedRequest(chargingStation, sendState, pending, false)
    }
  }

  private static handleTerminalTransactionEventPersistenceFailure (
    state: TransactionEventDeliveryState,
    queuedEvent: QueuedTransactionEvent | undefined,
    error: unknown
  ): never {
    const { connectorStatus, endedPredecessors } = state.context
    if (queuedEvent != null) {
      setTransactionEventQueueStaged(connectorStatus, queuedEvent, false)
      unblockTransactionEventQueueEntry(queuedEvent)
    }
    if (OCPP20ServiceUtils.restorePreDurableTransactionEventQueue(state)) {
      endedPredecessors?.onRolledBack?.()
    }
    if (error instanceof TransactionEventDeliveryError && error.outcome === 'aborted') {
      throw error
    }
    throw new TransactionEventDeliveryError('write-ahead-failed', error, false, true)
  }

  private static async handleTransactionEventDeliveryFailure (
    error: unknown,
    state: TransactionEventDeliveryState
  ): Promise<OCPP20TransactionEventResponse> {
    const failure: TransactionEventDeliveryFailureContext = {
      context: state.context,
      deliveryAttemptedByThisInvocation: state.deliveryAttemptedByThisInvocation,
      lifecycleAbortSignal: state.lifecycleAbortSignal,
      publicKeyDeliveryToken: state.publicKeyDeliveryToken,
      removeStagedEvent: () => {
        OCPP20ServiceUtils.removeStagedTransactionEvent(state)
      },
      stagedEvent: state.stagedEvent,
      transactionEventRequest: state.transactionEventRequest,
    }
    const { chargingStation, connectorStatus, terminalDeliveryIsCurrent } = failure.context
    if (terminalDeliveryIsCurrent?.() === false) throw error
    if (
      !OCPP20ServiceUtils.isLifecycleGenerationCurrent(
        chargingStation,
        failure.lifecycleAbortSignal
      )
    ) {
      throw error
    }
    if (
      OCPP20ServiceUtils.shouldRetainTransactionEventDelivery(error) &&
      failure.stagedEvent != null
    ) {
      const definitelyUnsent = error.definitelyUnsent
      if (definitelyUnsent) {
        const rollbackPersisted = await OCPP20ServiceUtils.rollbackDefinitelyUnsentTransactionEvent(
          chargingStation,
          connectorStatus,
          failure.stagedEvent,
          failure.publicKeyDeliveryToken,
          failure.deliveryAttemptedByThisInvocation,
          failure.lifecycleAbortSignal
        )
        if (!rollbackPersisted) {
          if (
            !OCPP20ServiceUtils.isLifecycleGenerationCurrent(
              chargingStation,
              failure.lifecycleAbortSignal
            )
          ) {
            throw error
          }
          return { idTokenInfo: undefined }
        }
      }
      OCPP20ServiceUtils.finishRetainedTransactionEventDelivery(
        failure,
        failure.stagedEvent,
        error,
        definitelyUnsent
      )
      return { idTokenInfo: undefined }
    }
    OCPP20ServiceUtils.rejectTransactionEventDelivery(failure, error)
  }

  private static handleTransactionEventPredecessorFailure (
    state: TransactionEventDeliveryState,
    queuedEvent: QueuedTransactionEvent,
    error: unknown
  ): void {
    const { chargingStation, connectorStatus } = state.context
    if (connectorStatus.transactionEventQueue?.includes(queuedEvent) !== true) return
    queuedEvent.meterValuePredecessorsPending = true
    invalidateTransactionEventQueueAccounting(connectorStatus)
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Failed to reconcile an Ended event after predecessor settlement:`,
      error
    )
  }

  private static incrementPendingTransactionEventDelivery (
    connectorStatus: ConnectorStatus,
    transactionId: string
  ): void {
    let counts = OCPP20ServiceUtils.pendingTransactionEventDeliveryCounts.get(connectorStatus)
    if (counts == null) {
      counts = new Map<string, number>()
      OCPP20ServiceUtils.pendingTransactionEventDeliveryCounts.set(connectorStatus, counts)
    }
    counts.set(transactionId, (counts.get(transactionId) ?? 0) + 1)
  }

  private static isChargingStationStopping (chargingStation: ChargingStation): boolean {
    return chargingStation.isStopping()
  }

  private static isConnectorRetransactedOrReplaced (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId: number | undefined,
    connectorStatus: ConnectorStatus
  ): boolean {
    const currentConnectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    return (
      currentConnectorStatus !== connectorStatus ||
      connectorStatus.transactionId != null ||
      connectorStatus.transactionStarted === true ||
      connectorStatus.transactionPending === true ||
      connectorStatus.transactionStarting === true ||
      connectorStatus.transactionEnding === true
    )
  }

  private static isLifecycleGenerationCurrent (
    chargingStation: ChargingStation,
    lifecycleAbortSignal?: AbortSignal
  ): boolean {
    return (
      lifecycleAbortSignal == null ||
      (chargingStation.lifecycleAbortSignal === lifecycleAbortSignal &&
        !lifecycleAbortSignal.aborted)
    )
  }

  /**
   * @param queuedEvent - Queued transaction event
   * @returns Whether the event is eligible to receive the rejected public key
   */
  private static isPublicKeyTransferTarget (queuedEvent: QueuedTransactionEvent): boolean {
    return (
      queuedEvent.deliveryAttempted !== true &&
      (!isTransactionEventQueueStaged(queuedEvent) ||
        queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Ended)
    )
  }

  private static isRetrySensitiveTerminationFailure (
    error: unknown,
    terminalPayloadPrepared: boolean
  ): boolean {
    return (
      !terminalPayloadPrepared ||
      error instanceof TransactionEventQueueCapacityError ||
      error instanceof TransactionEventSignedEvidenceError ||
      (error instanceof TransactionEventDeliveryError && error.outcome === 'write-ahead-failed')
    )
  }

  /**
   * Iterates the connectors holding an active transaction within the requested scope.
   * @param chargingStation - Target charging station
   * @param evseId - Optional EVSE identifier limiting the scope
   * @yields Connectors with an active transaction and their resolved EVSE identifier
   */
  private static * iterateTransactionConnectors (
    chargingStation: ChargingStation,
    evseId: number | undefined
  ): Generator<{ connectorId: number; evseId: number | undefined }> {
    if (evseId != null) {
      const evseStatus = chargingStation.getEvseStatus(evseId)
      if (evseStatus == null) return
      for (const [connectorId, connectorStatus] of evseStatus.connectors) {
        if (connectorStatus.transactionId != null) {
          yield { connectorId, evseId }
        }
      }
      return
    }
    for (const {
      connectorId,
      connectorStatus,
      evseId: connectorEvseId,
    } of chargingStation.iterateConnectors(true)) {
      if (connectorStatus.transactionId != null) {
        yield { connectorId, evseId: connectorEvseId }
      }
    }
  }

  private static async persistTerminalEventQueue (
    chargingStation: ChargingStation,
    terminalDeliveryAbortSignal: AbortSignal | undefined,
    terminalDeliveryIsCurrent: (() => boolean) | undefined
  ): Promise<void> {
    const persistence = chargingStation.persistTransactionEventQueues()
    if (terminalDeliveryAbortSignal == null) {
      await persistence
      return
    }
    if (terminalDeliveryAbortSignal.aborted) {
      OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    }
    const cancelled = Promise.withResolvers<undefined>()
    const onAbort = (): void => {
      cancelled.resolve(undefined)
    }
    terminalDeliveryAbortSignal.addEventListener('abort', onAbort, { once: true })
    try {
      await Promise.race([persistence, cancelled.promise])
      OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    } finally {
      terminalDeliveryAbortSignal.removeEventListener('abort', onAbort)
    }
  }

  private static prepareClockAlignedEvseSweepState (
    context: ClockAlignedMeterValuesSweepContext,
    evseId: number,
    evseStatus: EvseStatus
  ): ClockAlignedEvseSweepState {
    const { chargingStation, timestamp } = context
    let evseInTransaction = false
    for (const connectorStatus of evseStatus.connectors.values()) {
      if (hasOngoingTransaction(connectorStatus)) {
        evseInTransaction = true
        break
      }
    }
    const usesEvseMeterTemplate = evseId !== 0 && isNotEmptyArray(evseStatus.MeterValues)
    const connectors = [...evseStatus.connectors.entries()].sort(
      ([leftConnectorId], [rightConnectorId]) => leftConnectorId - rightConnectorId
    )
    const connectorStatuses = connectors.map(([, connectorStatus]) => connectorStatus)
    const evseIntervalBaselineKey = `evse:${evseId.toString()}:${context.alignedIntervalBaselineKey}`
    const evseIntervalBaselinesBeforeBuild = captureIntervalBaselineSnapshot(
      connectorStatuses.map(connectorStatus => ({ connectorStatus })),
      evseIntervalBaselineKey
    )
    const hasConnectorStationBaselineAtStart = connectorStatuses.some(
      connectorStatus =>
        connectorStatus.energyActiveImportIntervalBaselines?.[context.stationIntervalBaselineKey] !=
        null
    )
    const evseIntervalBaselineBeforeBuild = evseStatus.energyActiveImportIntervalBaseline
    const hasValidEvseIntervalBaseline = isValidEvseIntervalBaseline(
      evseIntervalBaselineBeforeBuild
    )
    const sharedEvseEnergyOwnerConnectorId =
      OCPP20ServiceUtils.resolveSharedEvseEnergyOwnerConnectorId(
        chargingStation,
        connectors,
        evseInTransaction,
        usesEvseMeterTemplate
      )
    const useInitialActiveIntervalObservation =
      usesEvseMeterTemplate &&
      evseInTransaction &&
      chargingStation.stationInfo?.meteringPerTransaction !== true &&
      !hasConnectorStationBaselineAtStart &&
      !hasValidEvseIntervalBaseline
    const stationIntervalInitialBaselines = new Map(
      connectors.map(([connectorId, connectorStatus]) => {
        const transactionRegister = connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0
        const alignedTransactionBaseline =
          connectorStatus.transactionEnergyActiveImportIntervalBaselines?.[
            context.alignedIntervalBaselineKey
          ] ?? 0
        return [
          connectorId,
          Math.max(
            0,
            (connectorStatus.energyActiveImportRegisterValue ?? 0) -
              Math.max(0, transactionRegister - alignedTransactionBaseline)
          ),
        ]
      })
    )
    const sharedEnergyInterval = getSharedEnergyObservationInterval(
      connectors,
      evseStatus.energyActiveImportRegisterLastUpdatedAt,
      timestamp,
      context.alignedInterval
    )
    const suppressEvseEmission =
      evseId !== 0 &&
      evseInTransaction &&
      OCPP20ServiceUtils.isAlignedDataSendDuringIdleEnabled(chargingStation, evseId)
    const sharedOwnerStatus =
      sharedEvseEnergyOwnerConnectorId != null
        ? evseStatus.connectors.get(sharedEvseEnergyOwnerConnectorId)
        : undefined
    const sharedOwnerTransactionId = sharedOwnerStatus?.transactionId
    const sharedOwnerSession =
      sharedOwnerTransactionId != null
        ? chargingStation.getCoherentSession(sharedOwnerTransactionId)
        : undefined
    const connectorsInBuildOrder =
      sharedEvseEnergyOwnerConnectorId != null
        ? [
            ...connectors.filter(
              ([connectorId]) => connectorId === sharedEvseEnergyOwnerConnectorId
            ),
            ...connectors.filter(
              ([connectorId]) => connectorId !== sharedEvseEnergyOwnerConnectorId
            ),
          ]
        : connectors
    return {
      connectors,
      connectorsInBuildOrder,
      connectorStatuses,
      evseEnergyActiveImportRegisterValue: usesEvseMeterTemplate
        ? sumConnectorEnergyRegisters(connectorStatuses)
        : undefined,
      evseId,
      evseIntervalBaselineBeforeBuild,
      evseIntervalBaselineKey,
      evseIntervalBaselinesBeforeBuild,
      evseInTransaction,
      evseStatus,
      hasConnectorStationBaselineAtStart,
      hasValidEvseIntervalBaseline,
      idleMeterConnectorId: undefined,
      initialActiveIntervalSamples: new Map<string, OCPP20SampledValue>(),
      initialCoherentIntervalTotals: new Map<string, number>(),
      initialLegacyIntervalMaximums: new Map<string, number>(),
      meterValues: [],
      physicalEvseRegisterSamples:
        usesEvseMeterTemplate && evseInTransaction ? new Set<string>() : undefined,
      sampledValueTemplates: [],
      sharedEnergyInterval,
      sharedEvseEnergyOwnerConnectorId,
      sharedIntervalObservationRecorded: false,
      sharedOwnerSession,
      sharedOwnerStatus,
      stationIntervalBaselinesSeeded: false,
      stationIntervalInitialBaselines,
      suppressEvseEmission,
      useInitialActiveIntervalObservation,
      usesEvseMeterTemplate,
    }
  }

  private static prepareOnlineEndedTransactionEvent (
    state: TransactionEventDeliveryState
  ): QueuedTransactionEvent | undefined {
    const { chargingStation, connectorId, connectorStatus, endedPredecessors, eventType, evseId } =
      state.context
    state.deleteEmptyStagedQueue = state.transactionEventQueueSnapshot?.queue == null
    if (eventType !== OCPP20TransactionEventEnumType.Ended) return undefined
    state.stagedEvent = OCPP20ServiceUtils.enqueueTransactionEvent(
      chargingStation,
      connectorStatus,
      state.transactionEventRequest,
      {
        meterValuePredecessorsPending:
          endedPredecessors != null && isNotEmptyArray(endedPredecessors.dependencies),
        ownerConnectorId: connectorId,
        ownerEvseId: evseId ?? connectorId,
        publicKeyDeliveryToken: state.publicKeyDeliveryToken,
      }
    )
    if (state.stagedEvent != null) {
      setTransactionEventQueueStaged(connectorStatus, state.stagedEvent, true)
      state.predecessorSettlement =
        OCPP20ServiceUtils.blockTransactionEventDeliveryUntilPredecessorsSettle(
          state,
          state.stagedEvent
        )
      return state.stagedEvent
    }
    return undefined
  }

  private static prepareTransactionEventDeliveryAttempt (
    state: TransactionEventDeliveryState
  ): void {
    const { connectorStatus, transactionId } = state.context
    state.publicKeyDeliveryToken = claimPublicKeyDelivery(
      connectorStatus,
      transactionId,
      state.transactionEventRequest,
      state.transactionEventRequest.meterValue?.some(meterValue =>
        meterValue.sampledValue.some(sampledValue =>
          isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
        )
      ) === true
    )
    if (
      (connectorStatus.transactionEventQueue?.length ?? 0) >
        Constants.MAX_TRANSACTION_EVENT_QUEUE_LENGTH ||
      getTransactionEventQueueBytes(connectorStatus.transactionEventQueue ?? []) >
        Constants.MAX_TRANSACTION_EVENT_QUEUE_BYTES
    ) {
      throw new TransactionEventQueueCapacityError()
    }
    if (state.stagedEvent != null) {
      state.deliveryAttemptedByThisInvocation = markTransactionEventQueueDeliveryAttempted(
        connectorStatus,
        state.stagedEvent
      )
    }
  }

  private static preserveDiscardedUpdatedIntervalEnergy (
    connectorStatus: ConnectorStatus,
    request: OCPP20TransactionEventRequest
  ): void {
    if (
      request.eventType !== OCPP20TransactionEventEnumType.Updated ||
      connectorStatus.transactionId?.toString() !== request.transactionInfo.transactionId
    ) {
      return
    }
    const intervalConsumption = getTransactionIntervalConsumptions(request.meterValue)
    transferDiscardedTransactionEventIntervalEnergy(connectorStatus, {
      request,
      seqNo: request.seqNo,
      timestamp: new Date(),
      ...(intervalConsumption != null && {
        transactionEnergyActiveImportIntervalConsumption: intervalConsumption,
      }),
    })
  }

  private static preserveQueuedTransactionEventsForReplay (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queuedEvent: QueuedTransactionEvent,
    publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined,
    error: unknown
  ): void {
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.sendQueuedTransactionEvents: Delivery interrupted for queued TransactionEvent with seqNo=${queuedEvent.seqNo.toString()}, preserving it and the remaining queue:`,
      error
    )
    retainPublicKeyDelivery(publicKeyDeliveryToken)
    // Release every eager (queued-before-delivery) awaiter now that the queue is safely
    // buffered for a later replay: the autonomous aligned emitter must not block on a
    // reconnect that may never happen. Events stay queued and deliver on reconnect.
    for (const preservedEvent of connectorStatus.transactionEventQueue ?? []) {
      if (preservedEvent.request.eventType === OCPP20TransactionEventEnumType.Updated) {
        OCPP20ServiceUtils.settleQueuedTransactionMeterValueDelivery(preservedEvent, false)
      }
    }
    chargingStation.saveTransactionEventQueues()
  }

  private static processClockAlignedConnector (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorId: number,
    connectorStatus: ConnectorStatus
  ): void {
    const { chargingStation } = context
    if (
      !state.evseInTransaction &&
      state.usesEvseMeterTemplate &&
      state.idleMeterConnectorId != null
    ) {
      return
    }
    // A transaction whose Ended delivery is in flight already reports as
    // an idle meter point; it must not emit another Updated event.
    // Only accepted Started transactions get TransactionEvent(Updated).
    // A pending remote start remains idle until then and reports through
    // the non-transactional MeterValues path.
    if (connectorStatus.transactionRestored === true) return
    const transactionId =
      canAdvanceAlignedEnergy(connectorStatus) && connectorStatus.transactionId != null
        ? connectorStatus.transactionId
        : undefined
    if (state.evseInTransaction && transactionId == null && state.usesEvseMeterTemplate) return
    const transactionMeterValueDelivery =
      transactionId != null && !state.suppressEvseEmission
        ? TransactionMeterValueDeliveryBarrier.begin(connectorStatus, transactionId)
        : undefined
    if (
      transactionId != null &&
      !state.suppressEvseEmission &&
      transactionMeterValueDelivery == null
    ) {
      throw new BaseError(
        `Cannot reserve clock-aligned TransactionEvent delivery for transaction ${transactionId.toString()}`
      )
    }
    if (
      transactionId != null &&
      (connectorStatus.transactionId?.toString() !== transactionId.toString() ||
        !canAdvanceAlignedEnergy(connectorStatus))
    ) {
      transactionMeterValueDelivery?.settle(true)
      return
    }
    const consumption: ClockAlignedIntervalBaselineConsumption = {
      evseIntervalBaseline: false,
      stationIntervalBaseline: false,
    }
    try {
      OCPP20ServiceUtils.runClockAlignedConnectorBuild(
        context,
        state,
        connectorId,
        connectorStatus,
        transactionId,
        transactionMeterValueDelivery,
        consumption
      )
    } catch (error: unknown) {
      transactionMeterValueDelivery?.settle(true)
      OCPP20ServiceUtils.restoreConsumedClockAlignedIntervalBaselines(
        context,
        state,
        connectorStatus,
        consumption
      )
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.emitClockAlignedMeterValues: ${getErrorMessage(error)}`
      )
    }
  }

  private static queueClockAlignedEvseMeterValuesRequest (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState
  ): void {
    const {
      alignedInterval,
      chargingStation,
      measurandsKey,
      pendingRequests,
      responseTimeoutMs,
      timestamp,
    } = context
    const { evseId, evseStatus } = state
    if (!isEmpty(state.initialActiveIntervalSamples)) {
      context.physicalMeterValues.push({
        sampledValue: [...state.initialActiveIntervalSamples.values()],
        timestamp,
      })
    }
    if (
      state.suppressEvseEmission ||
      !context.canSendNonTransactional ||
      state.evseInTransaction ||
      !isNotEmptyArray(state.meterValues)
    ) {
      return
    }
    let requestMeterValues = state.meterValues
    if (evseId !== 0 && state.meterValues.length > 1 && state.idleMeterConnectorId != null) {
      const energyRegisterWhOverride = sumConnectorEnergyRegisters(evseStatus.connectors.values())
      requestMeterValues = [
        buildClockAlignedConnectorMeterValue(
          chargingStation,
          {
            connectorId: state.idleMeterConnectorId,
            energyRegisterWhOverride,
            evseId,
            idle: true,
            sampledValueBaseline: aggregateClockAlignedSamples(
              state.meterValues,
              chargingStation.getNumberOfPhases()
            ),
            ...(isNotEmptyArray(state.sampledValueTemplates) && {
              sampledValueTemplates: state.sampledValueTemplates,
            }),
            timestamp,
          },
          alignedInterval,
          measurandsKey,
          OCPP20ReadingContextEnumType.SAMPLE_CLOCK
        ),
      ]
    }
    pendingRequests.push({
      evseId,
      send: () =>
        OCPP20ServiceUtils.sendClockAlignedMeterValuesRequest(chargingStation, {
          evseId,
          request: { evseId, meterValue: requestMeterValues },
          responseTimeoutMs,
          restoreIntervalBaselines:
            evseId === 0
              ? [
                  {
                    key: chargingStation,
                    restore: () => {
                      restoreIntervalBaselinesForKey(
                        context.stationIntervalBaselineKey,
                        context.stationIntervalBaselinesBeforeBuild
                      )
                    },
                  },
                ]
              : [
                  {
                    key: evseStatus,
                    restore: state.usesEvseMeterTemplate
                      ? () => {
                          restoreEvseAggregateIntervalBaseline(state)
                        }
                      : () => {
                          restoreIntervalBaselinesForKey(
                            state.evseIntervalBaselineKey,
                            state.evseIntervalBaselinesBeforeBuild
                          )
                        },
                  },
                ],
        }),
    })
  }

  private static queueTransactionEventBehindActiveDelivery (
    state: TransactionEventDeliveryState
  ): boolean {
    const { chargingStation, connectorId, connectorStatus, eventType, evseId } = state.context
    if (
      state.isReservedTriggeredDelivery ||
      eventType !== OCPP20TransactionEventEnumType.Updated ||
      !state.queuedBehindTransactionEventDelivery
    ) {
      return false
    }
    OCPP20ServiceUtils.enqueueTransactionEvent(
      chargingStation,
      connectorStatus,
      state.transactionEventRequest,
      {
        ownerConnectorId: connectorId,
        ownerEvseId: evseId ?? connectorId,
        publicKeyDeliveryToken: state.publicKeyDeliveryToken,
      }
    )
    OCPP20ServiceUtils.scheduleTransactionEventQueueDrain(
      chargingStation,
      connectorId,
      connectorStatus,
      evseId
    )
    retainPublicKeyDelivery(state.publicKeyDeliveryToken)
    return true
  }

  private static queueUnavailableTransactionEvent (
    state: TransactionEventDeliveryState
  ): QueuedTransactionEvent | undefined {
    const { chargingStation, connectorId, connectorStatus, endedPredecessors, eventType, evseId } =
      state.context
    const queuedEvent = OCPP20ServiceUtils.enqueueTransactionEvent(
      chargingStation,
      connectorStatus,
      state.transactionEventRequest,
      {
        markOffline: state.transactionEventRequest.offline === true,
        meterValuePredecessorsPending:
          endedPredecessors != null && isNotEmptyArray(endedPredecessors.dependencies),
        ownerConnectorId: connectorId,
        ownerEvseId: evseId ?? connectorId,
        publicKeyDeliveryToken: state.publicKeyDeliveryToken,
      }
    )
    if (queuedEvent != null) {
      state.predecessorSettlement =
        OCPP20ServiceUtils.blockTransactionEventDeliveryUntilPredecessorsSettle(state, queuedEvent)
    }
    retainPublicKeyDelivery(state.publicKeyDeliveryToken)
    logger.info(
      `${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Station ${state.webSocketOpen ? 'not accepted' : 'offline'}, queueing TransactionEvent with seqNo=${state.transactionEventRequest.seqNo.toString()}`
    )
    if (eventType === OCPP20TransactionEventEnumType.Ended && queuedEvent != null) {
      setTransactionEventQueueStaged(connectorStatus, queuedEvent, true)
    }
    return queuedEvent
  }

  /**
   * Reads an integer and clamps it to its canonical Device Model bounds.
   * @param chargingStation - Target charging station
   * @param componentName - Device Model component name
   * @param variableName - Device Model variable name
   * @param defaultValue - Fallback value
   * @param componentInstance - Optional component instance
   * @returns The bounded integer value
   */
  private static readBoundedVariableAsInteger (
    chargingStation: ChargingStation,
    componentName: string,
    variableName: string,
    defaultValue: number,
    componentInstance?: string
  ): number {
    const value = OCPP20ServiceUtils.readVariableAsInteger(
      chargingStation,
      componentName,
      variableName,
      defaultValue,
      componentInstance
    )
    const metadata = getVariableMetadata(componentName, variableName, componentInstance)
    return Math.min(metadata?.max ?? value, Math.max(metadata?.min ?? value, value))
  }

  private static readClockAlignedMeterValuesSweepContext (
    chargingStation: ChargingStation,
    timestamp: Date
  ): ClockAlignedMeterValuesSweepContext | undefined {
    const alignedDataIntervalSeconds =
      OCPP20ServiceUtils.readAlignedDataIntervalSeconds(chargingStation)
    if (alignedDataIntervalSeconds == null || alignedDataIntervalSeconds === 0) {
      return undefined
    }
    const alignedDataEnabled = OCPP20ServiceUtils.readVariableAsBoolean(
      chargingStation,
      OCPP20ComponentName.AlignedDataCtrlr,
      OCPP20RequiredVariableName.Enabled,
      false
    )
    if (!alignedDataEnabled) {
      return undefined
    }
    const sendDuringIdle = OCPP20ServiceUtils.isAlignedDataSendDuringIdleEnabled(chargingStation)
    // J01.FR.20: the station-scoped value suppresses the whole charging
    // station. More specific EVSE values are applied in the EVSE sweep below.
    // A pending remote start is not ongoing until its Started event is accepted.
    if (
      sendDuringIdle &&
      chargingStation
        .iterateConnectors(true)
        .some(({ connectorStatus }) => hasOngoingTransaction(connectorStatus))
    ) {
      return undefined
    }
    const responseTimeoutMs = OCPP20ServiceUtils.readVariableAsIntervalMs(
      chargingStation,
      OCPP20ComponentName.OCPPCommCtrlr,
      OCPP20RequiredVariableName.MessageTimeout,
      Constants.DEFAULT_MESSAGE_TIMEOUT_SECONDS,
      'Default'
    )
    const measurandsKey = buildConfigKey(
      OCPP20ComponentName.AlignedDataCtrlr,
      OCPP20RequiredVariableName.Measurands
    )
    const alignedEnergySamples = hasConfiguredAlignedEnergyMeasurand(chargingStation)
    const alignedIntervalEnergySamples =
      getConfigurationKey(chargingStation, measurandsKey)
        ?.value?.split(',')
        .some(
          measurand =>
            measurand.trim() === (OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL as string)
        ) === true
    const alignedInterval = secondsToMilliseconds(alignedDataIntervalSeconds)
    const stationIntervalBaselineKey = `station:${measurandsKey}`
    const stationIntervalBaselinesBeforeBuild = captureIntervalBaselineSnapshot(
      chargingStation.iterateConnectors(true),
      stationIntervalBaselineKey
    )
    const transactionEnergyNominalInterval = getTransactionEnergyNominalInterval(
      chargingStation,
      alignedInterval
    )
    return {
      alignedEnergySamples,
      alignedInterval,
      alignedIntervalBaselineKey: measurandsKey,
      alignedIntervalEnergySamples,
      canSendNonTransactional:
        chargingStation.isWebSocketConnectionOpened() && chargingStation.inAcceptedState(),
      chargingStation,
      measurandsKey,
      pendingRequests: [],
      physicalMeterValues: [],
      responseTimeoutMs,
      stationIntervalBaselineKey,
      stationIntervalBaselinesBeforeBuild,
      timestamp,
      transactionEnergyNominalInterval,
    }
  }

  private static readVariableAsIntervalMs (
    chargingStation: ChargingStation,
    componentName: string,
    variableName: string,
    defaultSeconds: number,
    componentInstance?: string
  ): number {
    const configuredSeconds = OCPP20ServiceUtils.readBoundedVariableAsInteger(
      chargingStation,
      componentName,
      variableName,
      defaultSeconds,
      componentInstance
    )
    const intervalSeconds =
      Number.isFinite(configuredSeconds) && configuredSeconds > 0
        ? configuredSeconds
        : defaultSeconds
    return clampToSafeTimerValue(secondsToMilliseconds(intervalSeconds))
  }

  private static rebuildQueuedEndedMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    queuedEvent: QueuedTransactionEvent,
    evseId?: number
  ): OCPP20TransactionEventRequest {
    const transactionId = queuedEvent.request.transactionInfo.transactionId
    const endedEventCarriedPublicKey =
      queuedTransactionEventHasRawSignedMeterValuePublicKey(queuedEvent)
    if (endedEventCarriedPublicKey && connectorStatus.transactionId?.toString() === transactionId) {
      connectorStatus.publicKeySentInTransaction = false
    }
    const meterValue = OCPP20ServiceUtils.buildTransactionEndedMeterValues(
      chargingStation,
      connectorId,
      transactionId,
      evseId
    )
    const request: OCPP20TransactionEventRequest = {
      ...queuedEvent.request,
      meterValue: isNotEmptyArray(meterValue) ? meterValue : undefined,
    }
    queuedEvent.request = request
    delete queuedEvent.transactionEnergyActiveImportIntervalBaselines
    delete queuedEvent.transactionEnergyActiveImportIntervalConsumption
    delete queuedEvent.transactionEnergyActiveImportRegisterValue
    Object.assign(
      queuedEvent,
      buildPersistentTransactionEnergyIntervalState(
        connectorStatus.transactionEnergyActiveImportIntervalBaselines
      )
    )
    const intervalConsumption = getTransactionIntervalConsumptions(meterValue)
    if (intervalConsumption != null) {
      queuedEvent.transactionEnergyActiveImportIntervalConsumption = intervalConsumption
    }
    if (connectorStatus.transactionEnergyActiveImportRegisterValue != null) {
      queuedEvent.transactionEnergyActiveImportRegisterValue =
        connectorStatus.transactionEnergyActiveImportRegisterValue
    }
    delete queuedEvent.meterValuePredecessorsPending
    invalidateTransactionEventQueueAccounting(connectorStatus)
    return request
  }

  private static async rebuildQueuedEndedMeterValuesWriteAhead (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queuedEvent: QueuedTransactionEvent,
    eventConnectorId: number,
    eventEvseId: number | undefined,
    lifecycleAbortSignal?: AbortSignal
  ): Promise<boolean> {
    OCPP20ServiceUtils.rebuildQueuedEndedMeterValues(
      chargingStation,
      eventConnectorId,
      connectorStatus,
      queuedEvent,
      eventEvseId
    )
    try {
      await chargingStation.persistTransactionEventQueues()
    } catch (error: unknown) {
      throw new TransactionEventDeliveryError('write-ahead-failed', error, false, true)
    }
    return OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)
  }

  private static async reconcileExhaustedStartedTransaction (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    transactionId: string,
    evseId?: number,
    markExhausted = false
  ): Promise<boolean> {
    if (connectorStatus.transactionStartedExhaustedTransactionId !== transactionId) {
      if (!markExhausted) return false
      connectorStatus.transactionStartedExhaustedTransactionId = transactionId
    }
    const hasRemainingTransactionEvents = connectorStatus.transactionEventQueue?.some(
      queuedEvent => queuedEvent.request.transactionInfo.transactionId === transactionId
    )
    if (hasRemainingTransactionEvents === true) {
      chargingStation.saveTransactionEventQueues()
      return true
    }

    const currentConnectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    const stillOwnsTransaction =
      currentConnectorStatus === connectorStatus &&
      connectorStatus.transactionId?.toString() === transactionId
    if (stillOwnsTransaction && connectorStatus.transactionEnding === true) {
      chargingStation.saveTransactionEventQueues()
      return true
    }
    delete connectorStatus.transactionStartedExhaustedTransactionId
    if (stillOwnsTransaction) {
      const replacementRestored = OCPP20ServiceUtils.restoreNextQueuedStartedTransaction(
        chargingStation,
        connectorId,
        connectorStatus,
        transactionId,
        evseId
      )
      if (!replacementRestored) {
        const transactionFinalized = await OCPP20ServiceUtils.cleanupEndedTransaction(
          chargingStation,
          connectorId,
          connectorStatus,
          evseId,
          transactionId
        )
        if (!transactionFinalized) {
          chargingStation.destroyCoherentSession(transactionId)
          chargingStation.saveTransactionEventQueues()
        }
      }
    } else {
      chargingStation.destroyCoherentSession(transactionId)
      chargingStation.saveTransactionEventQueues()
    }
    return true
  }

  private static async reconcileTransactionEventPredecessors (
    state: TransactionEventDeliveryState,
    queuedEvent: QueuedTransactionEvent,
    rejectionResults: boolean[]
  ): Promise<void> {
    const { chargingStation, connectorId, connectorStatus, evseId, terminalDeliveryIsCurrent } =
      state.context
    if (connectorStatus.transactionEventQueue?.includes(queuedEvent) !== true) {
      state.predecessorReconciliationReady = true
      return
    }
    if (rejectionResults.some(Boolean) && queuedEvent.deliveryAttempted !== true) {
      releasePublicKeyDelivery(state.publicKeyDeliveryToken)
      state.publicKeyDeliveryToken = undefined
      state.transactionEventRequest = OCPP20ServiceUtils.rebuildQueuedEndedMeterValues(
        chargingStation,
        connectorId,
        connectorStatus,
        queuedEvent,
        evseId
      )
    }
    delete queuedEvent.meterValuePredecessorsPending
    invalidateTransactionEventQueueAccounting(connectorStatus)
    await chargingStation.persistTransactionEventQueues()
    OCPP20ServiceUtils.ensureTerminalDeliveryIsCurrent(terminalDeliveryIsCurrent)
    state.predecessorReconciliationReady = true
    return undefined
  }

  private static recordClockAlignedOwnerPostBuildObservations (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    sharedRegisterBeforeBuild: number | undefined,
    meterValue: OCPP20MeterValue,
    stationBaseline: OCPP20SampledValue[] | undefined
  ): OCPP20MeterValue {
    const { alignedEnergySamples, chargingStation, timestamp } = context
    if (
      state.usesEvseMeterTemplate &&
      connectorId === state.sharedEvseEnergyOwnerConnectorId &&
      connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt?.getTime() ===
        timestamp.getTime()
    ) {
      OCPP20ServiceUtils.recordSharedObservationForClockAlignedOwner(
        context,
        state,
        connectorId,
        sharedRegisterBeforeBuild
      )
    }
    if (alignedEnergySamples && connectorId === state.sharedEvseEnergyOwnerConnectorId) {
      state.evseEnergyActiveImportRegisterValue = sumConnectorEnergyRegisters(
        state.evseStatus.connectors.values()
      )
    }
    if (stationBaseline != null) {
      return {
        ...meterValue,
        sampledValue: filterUnconvertibleDcStationSamples(
          meterValue.sampledValue,
          stationBaseline,
          chargingStation.stationInfo?.currentOutType
        ),
      }
    }
    return meterValue
  }

  private static recordEvseStationMeterValueContribution (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    options: {
      connectorId: number
      connectorStatus: ConnectorStatus
      dcEfficiency: number
      meterValue: OCPP20MeterValue
      stationAlignedPhysicalIntervalEnergyWh: number | undefined
      transactionAlignedIntervalEnergyWh: number
      transactionId: number | string | undefined
    }
  ): void {
    const { chargingStation } = context
    const sharedIntervalSamples = OCPP20ServiceUtils.buildSharedClockAlignedIntervalSamples(
      chargingStation,
      options.meterValue,
      options.dcEfficiency,
      options.stationAlignedPhysicalIntervalEnergyWh,
      options.transactionAlignedIntervalEnergyWh
    )
    const stationIntervalRatio =
      options.stationAlignedPhysicalIntervalEnergyWh != null &&
      options.transactionAlignedIntervalEnergyWh > 0
        ? options.stationAlignedPhysicalIntervalEnergyWh /
          options.transactionAlignedIntervalEnergyWh
        : 1
    const physicalMeterValueSource = OCPP20ServiceUtils.selectClockAlignedPhysicalMeterValueSource(
      options.meterValue,
      sharedIntervalSamples,
      stationIntervalRatio,
      state.useInitialActiveIntervalObservation,
      state.sharedEvseEnergyOwnerConnectorId,
      options.connectorId,
      options.transactionId
    )
    const physicalMeterValue = normalizePhysicalMeterValueForStationAggregation(
      physicalMeterValueSource,
      chargingStation.stationInfo?.currentOutType,
      options.dcEfficiency
    )
    const stationMeterValue =
      state.physicalEvseRegisterSamples != null
        ? filterDuplicateSharedEvseSamples(
          physicalMeterValue,
          state.physicalEvseRegisterSamples,
          options.transactionId != null &&
              (chargingStation.getCoherentSession(options.transactionId) != null ||
                (!isNotEmptyArray(sharedIntervalSamples) &&
                  !state.sharedIntervalObservationRecorded &&
                  chargingStation.stationInfo?.meteringPerTransaction === true))
        )
        : physicalMeterValue
    if (isNotEmptyArray(stationMeterValue.sampledValue)) {
      context.physicalMeterValues.push(stationMeterValue)
      if (isNotEmptyArray(sharedIntervalSamples)) {
        state.sharedIntervalObservationRecorded = true
      }
    }
  }

  private static recordInitialActiveIntervalObservation (
    chargingStation: ChargingStation,
    meterValue: OCPP20MeterValue,
    transactionId: number | string,
    dcEfficiency: number,
    state: ClockAlignedEvseSweepState
  ): void {
    const normalizedMeterValue = normalizePhysicalMeterValueForStationAggregation(
      meterValue,
      chargingStation.stationInfo?.currentOutType,
      dcEfficiency
    )
    for (const sampledValue of normalizedMeterValue.sampledValue) {
      if (sampledValue.measurand !== OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL) {
        continue
      }
      const identity = JSON.stringify([
        sampledValue.measurand,
        sampledValue.context,
        sampledValue.location,
        sampledValue.phase,
        canonicalizeCustomData(sampledValue.customData),
      ])
      const coherentSession = chargingStation.getCoherentSession(transactionId)
      if (coherentSession != null) {
        state.initialCoherentIntervalTotals.set(
          identity,
          (state.initialCoherentIntervalTotals.get(identity) ?? 0) + sampledValue.value
        )
      } else {
        state.initialLegacyIntervalMaximums.set(
          identity,
          Math.max(state.initialLegacyIntervalMaximums.get(identity) ?? 0, sampledValue.value)
        )
      }
      state.initialActiveIntervalSamples.set(identity, {
        ...sampledValue,
        value:
          (state.initialCoherentIntervalTotals.get(identity) ?? 0) +
          (state.initialLegacyIntervalMaximums.get(identity) ?? 0),
      })
    }
  }

  private static recordRepresentedInterval (
    representedIntervals: EnergyInterval[],
    baselineWh: number | undefined,
    representedEnergyWh: number,
    carryWh = 0
  ): number {
    if (typeof baselineWh === 'number' && Number.isFinite(baselineWh) && representedEnergyWh > 0) {
      const intervalEndWh = baselineWh - carryWh
      representedIntervals.push({
        end: intervalEndWh,
        start: intervalEndWh - representedEnergyWh,
      })
      return 0
    }
    return representedEnergyWh
  }

  private static recordSharedObservationForClockAlignedOwner (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorId: number,
    sharedRegisterBeforeBuild: number | undefined
  ): void {
    const { alignedInterval, chargingStation, timestamp, transactionEnergyNominalInterval } =
      context
    const currentSharedRegister = sumConnectorEnergyRegisters(state.evseStatus.connectors.values())
    const sharedObservationEnergyWh = Math.max(
      0,
      currentSharedRegister - (sharedRegisterBeforeBuild ?? 0)
    )
    if (sharedObservationEnergyWh > 0) {
      state.evseStatus.energyActiveImportRegisterValue =
        Math.max(0, state.evseStatus.energyActiveImportRegisterValue ?? 0) +
        sharedObservationEnergyWh
    }
    const sharedObservationInterval = state.sharedEnergyInterval
    state.evseStatus.energyActiveImportRegisterLastUpdatedAt = timestamp
    for (const [otherConnectorId, otherConnectorStatus] of state.connectors) {
      if (
        otherConnectorId === connectorId ||
        !canAdvanceAlignedEnergy(otherConnectorStatus) ||
        otherConnectorStatus.transactionId == null ||
        chargingStation.getCoherentSession(otherConnectorStatus.transactionId) != null ||
        (otherConnectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt != null &&
          otherConnectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt >= timestamp)
      ) {
        continue
      }
      const peerObservationEnergyWh = prorateSharedObservationEnergy(
        sharedObservationEnergyWh,
        sharedObservationInterval,
        otherConnectorStatus,
        timestamp,
        transactionEnergyNominalInterval ?? alignedInterval
      )
      otherConnectorStatus.transactionEnergyActiveImportRegisterValue =
        Math.max(0, otherConnectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) +
        peerObservationEnergyWh
      otherConnectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = timestamp
    }
  }

  private static recoverFailedTransactionStart (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus | undefined,
    transactionId: string
  ): void {
    const durableStarted = connectorStatus?.transactionEventQueue?.find(
      queuedEvent =>
        queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Started &&
        queuedEvent.request.transactionInfo.transactionId === transactionId
    )
    if (connectorStatus != null && durableStarted != null) {
      OCPP20ServiceUtils.restoreQueuedStartedTransaction(
        chargingStation,
        connectorId,
        connectorStatus,
        durableStarted,
        transactionId,
        chargingStation.getEvseIdByConnectorId(connectorId)
      )
    } else {
      // A failed Started delivery without a durable replay record must not
      // leak identity or sequence state into the next transaction attempt.
      resetConnectorStatus(connectorStatus)
      chargingStation.destroyCoherentSession(transactionId)
    }
  }

  private static async recoverQueuedTransactionEventDelivery (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queue: QueuedTransactionEvent[],
    queuedEvent: QueuedTransactionEvent,
    eventConnectorId: number,
    eventEvseId: number | undefined,
    deliveryAttempt: QueuedTransactionEventDeliveryAttempt,
    drainState: QueuedTransactionEventDrainState,
    error: unknown,
    lifecycleAbortSignal?: AbortSignal
  ): Promise<boolean> {
    if (!OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
      return true
    }
    if (isDefinitelyUnsentPreSendOrWriteAheadFailure(error)) {
      const rollbackPersisted = await OCPP20ServiceUtils.rollbackDefinitelyUnsentTransactionEvent(
        chargingStation,
        connectorStatus,
        queuedEvent,
        deliveryAttempt.publicKeyDeliveryToken,
        deliveryAttempt.attempted,
        lifecycleAbortSignal
      )
      if (!rollbackPersisted) return true
      retainPublicKeyDelivery(deliveryAttempt.publicKeyDeliveryToken)
      if (error.outcome === 'write-ahead-failed') return false
    }
    if (isPreserveForReplayDeliveryError(error)) {
      OCPP20ServiceUtils.preserveQueuedTransactionEventsForReplay(
        chargingStation,
        connectorStatus,
        queuedEvent,
        deliveryAttempt.publicKeyDeliveryToken,
        error
      )
      drainState.queueChanged = false
      return true
    }
    const deliveryError = error as TransactionEventDeliveryError
    if (queue[0] !== queuedEvent) return false
    const failedTransactionId = queuedEvent.request.transactionInfo.transactionId
    shiftBoundedTransactionEvent(
      connectorStatus,
      isPreserveIntervalEnergyOnUpdatedFailure(queuedEvent, deliveryError)
    )
    OCPP20ServiceUtils.settleQueuedTransactionMeterValueDelivery(queuedEvent, true)
    OCPP20ServiceUtils.transferRejectedTransactionEventPublicKey(
      connectorStatus,
      queuedEvent.request,
      deliveryAttempt.publicKeyDeliveryToken
    )
    drainState.queueChanged = true
    const disposalReason =
      deliveryError.outcome === 'pre-send-failed'
        ? 'after a local pre-send failure'
        : 'after configured delivery attempts'
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.sendQueuedTransactionEvents: Discarding queued TransactionEvent with seqNo=${queuedEvent.seqNo.toString()} ${disposalReason}:`,
      deliveryError
    )
    if (queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Ended) {
      return OCPP20ServiceUtils.cleanupEndedQueuedTransactionEvent(
        chargingStation,
        connectorStatus,
        eventConnectorId,
        eventEvseId,
        failedTransactionId,
        drainState,
        lifecycleAbortSignal
      )
    }
    if (
      await OCPP20ServiceUtils.reconcileExhaustedStartedTransaction(
        chargingStation,
        eventConnectorId,
        connectorStatus,
        failedTransactionId,
        eventEvseId,
        queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Started
      )
    ) {
      if (!OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
        return true
      }
      drainState.queueChanged = false
    }
    return false
  }

  private static registrationAllowsClockAlignedSend (
    chargingStation: ChargingStation,
    pending: PendingClockAlignedMeterValuesRequest
  ): boolean {
    return (
      chargingStation.inAcceptedState() ||
      (pending.triggerMessage === true && chargingStation.inPendingState())
    )
  }

  private static rejectTransactionEventDelivery (
    failure: TransactionEventDeliveryFailureContext,
    error: unknown
  ): never {
    const { chargingStation, connectorStatus } = failure.context
    failure.removeStagedEvent()
    if (
      error instanceof TransactionEventDeliveryError &&
      (error.outcome === 'pre-send-failed' ||
        (error.outcome === 'exhausted' && error.confirmedRejected))
    ) {
      OCPP20ServiceUtils.preserveDiscardedUpdatedIntervalEnergy(
        connectorStatus,
        failure.transactionEventRequest
      )
      chargingStation.saveTransactionEventQueues()
    }
    const definitelyRejected =
      error instanceof TransactionEventQueueCapacityError ||
      error instanceof TransactionEventSignedEvidenceError ||
      (error instanceof TransactionEventDeliveryError &&
        (error.outcome === 'pre-send-failed' || error.confirmedRejected || error.definitelyUnsent))
    if (definitelyRejected) {
      OCPP20ServiceUtils.transferRejectedTransactionEventPublicKey(
        connectorStatus,
        failure.transactionEventRequest,
        failure.publicKeyDeliveryToken
      )
      chargingStation.saveTransactionEventQueues()
    } else {
      retainPublicKeyDelivery(failure.publicKeyDeliveryToken)
    }
    throw error
  }

  private static releaseTransactionEventDeliveryStaging (
    state: TransactionEventDeliveryState
  ): void {
    const { chargingStation, connectorStatus, terminalDeliveryIsCurrent } = state.context
    if (
      state.stagedEvent != null &&
      terminalDeliveryIsCurrent?.() !== false &&
      connectorStatus.transactionEventQueue?.includes(state.stagedEvent) === true &&
      OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, state.lifecycleAbortSignal)
    ) {
      setTransactionEventQueueStaged(connectorStatus, state.stagedEvent, false)
    }
  }

  private static removeStagedTransactionEvent (
    state: TransactionEventDeliveryState,
    persistRemoval = true
  ): void {
    const { chargingStation, connectorStatus } = state.context
    if (state.stagedEvent == null) return
    const queue = connectorStatus.transactionEventQueue
    let removed = false
    if (queue?.at(0) === state.stagedEvent) {
      removed = shiftBoundedTransactionEvent(connectorStatus) === state.stagedEvent
    } else {
      const stagedIndex = queue?.indexOf(state.stagedEvent) ?? -1
      if (stagedIndex >= 0) {
        queue?.splice(stagedIndex, 1)
        invalidateTransactionEventQueueAccounting(connectorStatus)
        removed = true
      }
    }
    if (removed) {
      if (queue != null && isEmpty(queue) && state.deleteEmptyStagedQueue) {
        delete connectorStatus.transactionEventQueue
        invalidateTransactionEventQueueAccounting(connectorStatus)
      }
      if (persistRemoval) chargingStation.saveTransactionEventQueues()
    }
  }

  private static resetConnectorStatusIfTransactionOwnershipHolds (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    txId: number | string | undefined
  ): void {
    const currentTransactionId = connectorStatus.transactionId?.toString()
    const currentPostTransactionDelayId = connectorStatus.postTransactionDelayTransactionId
    if (
      (currentTransactionId == null || currentTransactionId === txId?.toString()) &&
      (currentPostTransactionDelayId == null || currentPostTransactionDelayId === txId)
    ) {
      resetConnectorStatus(connectorStatus)
      connectorStatus.locked = false
      OCPP20ServiceUtils.setConnectorStatusFromAvailability(chargingStation, connectorStatus)
    }
  }

  private static resolveActiveTransaction (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId?: number
  ): { connectorStatus: ConnectorStatus; transactionId: string } {
    const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
    const transactionId = connectorStatus?.transactionId?.toString()
    const hasDurableStarted = connectorStatus?.transactionEventQueue?.some(
      queuedEvent =>
        queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Started &&
        queuedEvent.request.transactionInfo.transactionId === transactionId
    )
    if (
      connectorStatus != null &&
      !isTransactionEnding(connectorStatus) &&
      (connectorStatus.transactionStarted === true ||
        connectorStatus.transactionPending === true ||
        connectorStatus.transactionStarting === true ||
        (connectorStatus.transactionRestored === true && hasDurableStarted === true)) &&
      transactionId != null
    ) {
      if (typeof connectorStatus.transactionId !== 'string') {
        logger.warn(
          `${chargingStation.logPrefix()} ${moduleName}.resolveActiveTransaction: Non-string transaction ID ${transactionId} converted to string for OCPP 2.0.1`
        )
      }
      return { connectorStatus, transactionId }
    }
    throw new OCPPError(
      ErrorType.PROPERTY_CONSTRAINT_VIOLATION,
      `No active transaction on connector ${connectorId.toString()}`
    )
  }

  private static resolveSharedEvseEnergyOwnerConnectorId (
    chargingStation: ChargingStation,
    connectors: [number, ConnectorStatus][],
    evseInTransaction: boolean,
    usesEvseMeterTemplate: boolean
  ): number | undefined {
    if (!(
      usesEvseMeterTemplate &&
      evseInTransaction &&
      chargingStation.stationInfo?.meteringPerTransaction !== true
    )) {
      return undefined
    }
    const hasCoherentTransaction = connectors.some(([, connectorStatus]) => {
      return (
        canAdvanceAlignedEnergy(connectorStatus) &&
        connectorStatus.transactionId != null &&
        chargingStation.getCoherentSession(connectorStatus.transactionId) != null
      )
    })
    const coherentOwner = hasCoherentTransaction
      ? connectors.find(([, connectorStatus]) => {
        return (
          canAdvanceAlignedEnergy(connectorStatus) &&
            connectorStatus.transactionId != null &&
            chargingStation.getCoherentSession(connectorStatus.transactionId) == null
        )
      })?.[0]
      : undefined
    return (
      coherentOwner ??
      connectors.find(([, connectorStatus]) => canAdvanceAlignedEnergy(connectorStatus))?.[0]
    )
  }

  private static resolveTransactionId (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus | undefined
  ): string {
    let transactionId = connectorStatus?.transactionId as string | undefined
    if (transactionId == null) {
      transactionId = generateUUID()
      if (connectorStatus != null) {
        connectorStatus.transactionId = transactionId
      }
      OCPP20ServiceUtils.resetTransactionSequenceNumber(chargingStation, connectorId)
    }
    return transactionId
  }

  private static restoreAfterEmptyClockAlignedMeterValue (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorStatus: ConnectorStatus,
    transactionMeterValueDelivery: TransactionMeterValueDelivery | undefined
  ): void {
    transactionMeterValueDelivery?.settle(true)
    if (state.evseId === 0) {
      restoreIntervalBaselinesForKey(
        context.stationIntervalBaselineKey,
        context.stationIntervalBaselinesBeforeBuild
      )
    } else if (state.usesEvseMeterTemplate) {
      restoreEvseAggregateIntervalBaseline(state)
    } else {
      restoreIntervalBaselineForKey(
        connectorStatus,
        state.evseIntervalBaselineKey,
        state.evseIntervalBaselinesBeforeBuild
      )
    }
  }

  private static restoreConsumedClockAlignedIntervalBaselines (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorStatus: ConnectorStatus,
    consumption: ClockAlignedIntervalBaselineConsumption
  ): void {
    if (consumption.evseIntervalBaseline) {
      if (state.usesEvseMeterTemplate) {
        restoreEvseAggregateIntervalBaseline(state)
      } else {
        restoreIntervalBaselineForKey(
          connectorStatus,
          state.evseIntervalBaselineKey,
          state.evseIntervalBaselinesBeforeBuild
        )
      }
    }
    if (consumption.stationIntervalBaseline) {
      if (state.evseId === 0) {
        restoreIntervalBaselinesForKey(
          context.stationIntervalBaselineKey,
          context.stationIntervalBaselinesBeforeBuild
        )
      } else if (state.usesEvseMeterTemplate) {
        for (const [, physicalConnectorStatus] of state.connectors) {
          restoreIntervalBaselineForKey(
            physicalConnectorStatus,
            context.stationIntervalBaselineKey,
            context.stationIntervalBaselinesBeforeBuild
          )
        }
      } else {
        restoreIntervalBaselineForKey(
          connectorStatus,
          context.stationIntervalBaselineKey,
          context.stationIntervalBaselinesBeforeBuild
        )
      }
    }
  }

  private static restoreExhaustedStartedTransactionIfNeeded (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queuedEvent: QueuedTransactionEvent,
    eventConnectorId: number,
    eventEvseId: number | undefined
  ): void {
    const exhaustedStartedTransactionId = connectorStatus.transactionStartedExhaustedTransactionId
    if (
      queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Started &&
      exhaustedStartedTransactionId != null &&
      exhaustedStartedTransactionId !== queuedEvent.request.transactionInfo.transactionId
    ) {
      OCPP20ServiceUtils.restoreNextQueuedStartedTransaction(
        chargingStation,
        eventConnectorId,
        connectorStatus,
        exhaustedStartedTransactionId,
        eventEvseId
      )
      delete connectorStatus.transactionStartedExhaustedTransactionId
    }
  }

  private static restoreNextQueuedStartedTransaction (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    failedTransactionId: string,
    evseId?: number
  ): boolean {
    const queuedStarted = connectorStatus.transactionEventQueue?.[0]
    if (queuedStarted?.request.eventType !== OCPP20TransactionEventEnumType.Started) return false

    return OCPP20ServiceUtils.restoreQueuedStartedTransaction(
      chargingStation,
      connectorId,
      connectorStatus,
      queuedStarted,
      failedTransactionId,
      evseId
    )
  }

  private static restorePreDurableTransactionEventQueue (
    state: TransactionEventDeliveryState
  ): boolean {
    const { connectorStatus } = state.context
    if (state.transactionEventQueueSnapshot == null || state.queueSnapshotRestored) return false
    state.queueSnapshotRestored = true
    restoreTransactionEventQueueSnapshot(connectorStatus, state.transactionEventQueueSnapshot)
    return true
  }

  private static restoreQueuedEndedEvents (
    activeTransaction: { connectorStatus: ConnectorStatus; transactionId: string },
    operation: StopTransactionOperation
  ): { hasDurableEnded: boolean; queueStateChanged: boolean } {
    let hasDurableEnded = operation.durableEndedEvent != null
    let queueStateChanged = false
    // Snapshot required: the loop removes events from the live queue
    const transactionEventQueueSnapshot = [
      ...(activeTransaction.connectorStatus.transactionEventQueue ?? []),
    ]
    for (const queuedEvent of transactionEventQueueSnapshot) {
      if (
        queuedEvent.request.eventType !== OCPP20TransactionEventEnumType.Ended ||
        queuedEvent.request.transactionInfo.transactionId !== activeTransaction.transactionId
      ) {
        continue
      }
      if (operation.durableEndedEvent === queuedEvent) {
        setTransactionEventQueueStaged(activeTransaction.connectorStatus, queuedEvent, false)
        hasDurableEnded = true
      } else if (isTransactionEventQueueStaged(queuedEvent)) {
        queueStateChanged =
          removeBoundedTransactionEvent(activeTransaction.connectorStatus, queuedEvent) ||
          queueStateChanged
      }
    }
    return { hasDurableEnded, queueStateChanged }
  }

  private static restoreQueuedStartedTransaction (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    queuedStarted: QueuedTransactionEvent,
    discardedTransactionId: string,
    evseId?: number
  ): boolean {
    if (queuedStarted.request.eventType !== OCPP20TransactionEventEnumType.Started) return false

    OCPP20ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId, evseId)
    OCPP20ServiceUtils.stopEndedMeterValues(chargingStation, connectorId, evseId)
    setTransactionEventQueueStaged(connectorStatus, queuedStarted, false)
    resetConnectorStatus(connectorStatus)
    chargingStation.destroyCoherentSession(discardedTransactionId)
    const replacementTransactionId = queuedStarted.request.transactionInfo.transactionId
    const replacementEvents = (connectorStatus.transactionEventQueue ?? []).filter(
      queuedEvent => queuedEvent.request.transactionInfo.transactionId === replacementTransactionId
    )
    const replacementEnergyWh = replacementEvents.reduce((latestEnergyWh, queuedEvent) => {
      const energyWh = queuedEvent.transactionEnergyActiveImportRegisterValue
      return typeof energyWh === 'number' && Number.isFinite(energyWh) && energyWh >= 0
        ? energyWh
        : latestEnergyWh
    }, 0)
    const replacementIntervalBaselines =
      replacementEvents.at(-1)?.transactionEnergyActiveImportIntervalBaselines
    connectorStatus.transactionId = replacementTransactionId
    connectorStatus.transactionIdTag = replacementEvents.find(
      queuedEvent => queuedEvent.request.idToken != null
    )?.request.idToken?.idToken
    connectorStatus.transactionBeginMeterValue = queuedStarted.request.meterValue?.[0]
    if (replacementIntervalBaselines != null) {
      connectorStatus.transactionEnergyActiveImportIntervalBaselines = {
        ...replacementIntervalBaselines,
      }
    }
    connectorStatus.transactionEnergyActiveImportRegisterValue = Math.max(0, replacementEnergyWh)
    connectorStatus.transactionSeqNo = Math.max(
      queuedStarted.seqNo,
      ...replacementEvents.map(queuedEvent => queuedEvent.seqNo)
    )
    connectorStatus.transactionStart = queuedStarted.request.timestamp
    connectorStatus.transactionStarting = true
    connectorStatus.transactionRestored = true
    if (replacementEvents.some(queuedEvent => queuedEvent.request.evse != null)) {
      connectorStatus.transactionEvseSent = true
    }
    if (replacementEvents.some(queuedEvent => queuedEvent.request.idToken != null)) {
      connectorStatus.transactionIdTokenSent = true
    }
    if (
      replacementEvents.some(queuedEvent =>
        queuedTransactionEventHasPublicKey(queuedEvent, replacementTransactionId)
      )
    ) {
      connectorStatus.publicKeySentInTransaction = true
    }
    chargingStation.saveTransactionEventQueues()
    return true
  }

  private static async restoreRetrySensitiveTerminationState (
    chargingStation: ChargingStation,
    options: {
      ownsTransaction: () => boolean
      restoreRetrySensitiveState: () => void
    }
  ): Promise<void> {
    const { ownsTransaction, restoreRetrySensitiveState } = options
    if (!ownsTransaction()) {
      return
    }
    restoreRetrySensitiveState()
    try {
      await chargingStation.persistTransactionEventQueues()
    } catch (persistenceError: unknown) {
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.terminateTransaction: Failed to persist restored transaction state:`,
        persistenceError
      )
    }
  }

  private static restoreTransactionStateAfterCancel (
    chargingStation: ChargingStation,
    connectorId: number,
    evseId: number | undefined,
    activeTransaction: { connectorStatus: ConnectorStatus; transactionId: string },
    operation: StopTransactionOperation,
    transactionEndingAtEntry: boolean | undefined
  ): boolean {
    let stillOwnsTransaction = false
    try {
      stillOwnsTransaction =
        chargingStation.getConnectorStatus(connectorId, evseId) ===
          activeTransaction.connectorStatus &&
        activeTransaction.connectorStatus.transactionId?.toString() ===
          activeTransaction.transactionId
    } catch {
      // A removed connector cannot still be owned by this operation.
    }
    if (!stillOwnsTransaction) {
      return false
    }
    let queueStateChanged = false
    const preDurableQueueRestored =
      operation.durableEndedEvent == null && (operation.restorePreDurableEndedQueue?.() ?? false)
    queueStateChanged = preDurableQueueRestored || queueStateChanged
    delete operation.restorePreDurableEndedQueue
    let hasDurableEnded = operation.durableEndedEvent != null
    if (!preDurableQueueRestored) {
      const queuedEndedEvents = OCPP20ServiceUtils.restoreQueuedEndedEvents(
        activeTransaction,
        operation
      )
      queueStateChanged = queuedEndedEvents.queueStateChanged || queueStateChanged
      hasDurableEnded = queuedEndedEvents.hasDurableEnded
    }
    if (!hasDurableEnded) {
      if (operation.restoreRetrySensitiveState == null) {
        activeTransaction.connectorStatus.transactionEnding = transactionEndingAtEntry
      } else {
        operation.restoreRetrySensitiveState()
      }
      activeTransaction.connectorStatus.transactionRestored = true
      queueStateChanged = true
    }
    return queueStateChanged
  }

  private static resumeConnectorTransactionMeterValues (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    evseId: number | undefined,
    resumedAt: Date
  ): void {
    const transactionId = connectorStatus.transactionId
    if (transactionId == null) return
    const persistedEnergy = connectorStatus.transactionEnergyActiveImportRegisterValue
    const persistedEnergyWh =
      typeof persistedEnergy === 'number' &&
      Number.isFinite(persistedEnergy) &&
      persistedEnergy >= 0
        ? persistedEnergy
        : 0
    connectorStatus.transactionEnergyActiveImportRegisterValue = persistedEnergyWh
    const restoredSession =
      chargingStation.getCoherentSession(transactionId) ??
      chargingStation.createCoherentSession(transactionId, connectorId, evseId)
    if (restoredSession != null) {
      restoredSession.socPercent = Math.min(
        Constants.SOC_MAXIMUM_PERCENT,
        Math.max(
          0,
          restoredSession.socPercent +
            (persistedEnergyWh / restoredSession.profile.batteryCapacityWh) *
              Constants.SOC_MAXIMUM_PERCENT
        )
      )
    }
    connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = resumedAt
    if (evseId != null && chargingStation.stationInfo?.meteringPerTransaction !== true) {
      const evseStatus = chargingStation.getEvseStatus(evseId)
      if (evseStatus != null) {
        evseStatus.energyActiveImportRegisterLastUpdatedAt = resumedAt
      }
    }
    OCPP20ServiceUtils.startUpdatedMeterValues(
      chargingStation,
      connectorId,
      OCPP20ServiceUtils.getTxUpdatedInterval(chargingStation),
      evseId
    )
    OCPP20ServiceUtils.startEndedMeterValues(
      chargingStation,
      connectorId,
      OCPP20ServiceUtils.getTxEndedInterval(chargingStation),
      evseId
    )
    delete connectorStatus.transactionRestored
  }

  private static async rollbackDefinitelyUnsentTransactionEvent (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queuedEvent: QueuedTransactionEvent,
    publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined,
    clearDeliveryAttempted: boolean,
    lifecycleAbortSignal?: AbortSignal
  ): Promise<boolean> {
    if (clearDeliveryAttempted) {
      queuedEvent.deliveryAttempted = false
      invalidateTransactionEventQueueAccounting(connectorStatus)
    }
    setTransactionEventQueueStaged(connectorStatus, queuedEvent, false)
    try {
      await chargingStation.persistTransactionEventQueues()
      return OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)
    } catch (rollbackError: unknown) {
      if (!OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
        return false
      }
      restoreRejectedTransactionEventIntervalCarry(connectorStatus, queuedEvent)
      if (removeBoundedTransactionEvent(connectorStatus, queuedEvent)) {
        OCPP20ServiceUtils.settleQueuedTransactionMeterValueDelivery(queuedEvent, true)
      }
      OCPP20ServiceUtils.transferRejectedTransactionEventPublicKey(
        connectorStatus,
        queuedEvent.request,
        publicKeyDeliveryToken
      )
      chargingStation.saveTransactionEventQueues()
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.rollbackDefinitelyUnsentTransactionEvent: Failed to persist retryable state; discarded the unverifiable in-memory event after preserving its evidence:`,
        rollbackError
      )
      throw rollbackError
    }
  }

  private static rollbackEagerTransactionEvent (
    context: SendTransactionEventContext,
    eagerDelivery: TransactionMeterValueDelivery,
    previousSeqNo: ConnectorStatus['transactionSeqNo'],
    previousEvseSent: ConnectorStatus['transactionEvseSent'],
    previousIdTokenSent: ConnectorStatus['transactionIdTokenSent']
  ): void {
    const { connectorStatus } = context
    if (previousSeqNo == null) delete connectorStatus.transactionSeqNo
    else connectorStatus.transactionSeqNo = previousSeqNo
    if (previousEvseSent == null) delete connectorStatus.transactionEvseSent
    else connectorStatus.transactionEvseSent = previousEvseSent
    if (previousIdTokenSent == null) delete connectorStatus.transactionIdTokenSent
    else connectorStatus.transactionIdTokenSent = previousIdTokenSent
    eagerDelivery.settle(true)
    context.transactionMeterValueDelivery = undefined
  }

  private static runClockAlignedConnectorBuild (
    context: ClockAlignedMeterValuesSweepContext,
    state: ClockAlignedEvseSweepState,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    transactionId: number | string | undefined,
    transactionMeterValueDelivery: TransactionMeterValueDelivery | undefined,
    consumption: ClockAlignedIntervalBaselineConsumption
  ): void {
    const {
      alignedInterval,
      alignedIntervalEnergySamples,
      canSendNonTransactional,
      chargingStation,
      measurandsKey,
    } = context
    const { evseId } = state
    let evseAlignedPhysicalIntervalEnergyWh: number | undefined
    let stationAlignedPhysicalIntervalEnergyWh: number | undefined
    if (
      evseId !== 0 &&
      transactionId == null &&
      canSendNonTransactional &&
      alignedIntervalEnergySamples
    ) {
      evseAlignedPhysicalIntervalEnergyWh =
        OCPP20ServiceUtils.consumeIdleConnectorEvseIntervalBaseline(
          state,
          connectorId,
          connectorStatus,
          consumption
        )
    }
    const stationBaseline =
      evseId === 0
        ? buildStationClockAlignedSampleBaseline(chargingStation, context.physicalMeterValues)
        : undefined
    const sharedRegisterBeforeBuild = state.evseEnergyActiveImportRegisterValue
    const transactionIntervalCarryBeforeBuild =
      Math.max(
        0,
        (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) -
          (connectorStatus.transactionEnergyActiveImportIntervalBaselines?.[
            context.alignedIntervalBaselineKey
          ] ?? 0)
      ) +
      (connectorStatus.transactionEnergyActiveImportIntervalCarry?.[
        context.alignedIntervalBaselineKey
      ] ?? 0)
    const transactionRegisterBeforeBuild =
      connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0
    let meterValue = buildClockAlignedConnectorMeterValue(
      chargingStation,
      OCPP20ServiceUtils.buildClockAlignedConnectorMeterValueOptions(
        context,
        state,
        connectorId,
        connectorStatus,
        transactionId,
        stationBaseline,
        evseAlignedPhysicalIntervalEnergyWh
      ),
      alignedInterval,
      measurandsKey,
      OCPP20ReadingContextEnumType.SAMPLE_CLOCK
    )
    meterValue = OCPP20ServiceUtils.recordClockAlignedOwnerPostBuildObservations(
      context,
      state,
      connectorId,
      connectorStatus,
      sharedRegisterBeforeBuild,
      meterValue,
      stationBaseline
    )
    if (!isNotEmptyArray(meterValue.sampledValue)) {
      OCPP20ServiceUtils.restoreAfterEmptyClockAlignedMeterValue(
        context,
        state,
        connectorStatus,
        transactionMeterValueDelivery
      )
      return
    }
    const configuredEfficiency =
      chargingStation.stationInfo?.currentOutType === CurrentType.DC
        ? (chargingStation.stationInfo.conversionEfficiency ?? 1)
        : 1
    const dcEfficiency = configuredEfficiency > 0 ? configuredEfficiency : 1
    if (state.useInitialActiveIntervalObservation && transactionId != null) {
      OCPP20ServiceUtils.recordInitialActiveIntervalObservation(
        chargingStation,
        meterValue,
        transactionId,
        dcEfficiency,
        state
      )
    }
    if (
      canSendNonTransactional &&
      alignedIntervalEnergySamples &&
      meterValue.sampledValue.some(
        sample => sample.measurand === OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL
      )
    ) {
      stationAlignedPhysicalIntervalEnergyWh =
        OCPP20ServiceUtils.consumeClockAlignedStationIntervalBaselines(
          context,
          state,
          connectorId,
          connectorStatus
        )
      consumption.stationIntervalBaseline = true
    }
    OCPP20ServiceUtils.finishClockAlignedConnector(context, state, {
      connectorId,
      connectorStatus,
      dcEfficiency,
      meterValue,
      stationAlignedPhysicalIntervalEnergyWh,
      transactionId,
      transactionIntervalCarryBeforeBuild,
      transactionMeterValueDelivery,
      transactionRegisterBeforeBuild,
    })
  }

  private static saveQueuedTransactionEventQueuesIfLifecycleCurrent (
    chargingStation: ChargingStation,
    lifecycleAbortSignal?: AbortSignal
  ): void {
    if (OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
      chargingStation.saveTransactionEventQueues()
    }
  }

  private static scheduleTransactionEventQueueDrain (
    chargingStation: ChargingStation,
    connectorId: number,
    connectorStatus: ConnectorStatus,
    evseId?: number
  ): void {
    if (
      OCPP20ServiceUtils.isChargingStationStopping(chargingStation) ||
      OCPP20ServiceUtils.transactionEventQueueDrains.has(connectorStatus)
    ) {
      return
    }
    OCPP20ServiceUtils.transactionEventQueueDrains.add(connectorStatus)
    const initialQueueHead = connectorStatus.transactionEventQueue?.[0]
    OCPP20ServiceUtils.sendQueuedTransactionEvents(chargingStation, connectorId, evseId)
      .finally(() => {
        OCPP20ServiceUtils.transactionEventQueueDrains.delete(connectorStatus)
        if (
          connectorStatus.transactionEventQueue?.[0] !== initialQueueHead &&
          isNotEmptyArray(connectorStatus.transactionEventQueue) &&
          !OCPP20ServiceUtils.isChargingStationStopping(chargingStation) &&
          chargingStation.isWebSocketConnectionOpened() &&
          chargingStation.inAcceptedState()
        ) {
          OCPP20ServiceUtils.scheduleTransactionEventQueueDrain(
            chargingStation,
            connectorId,
            connectorStatus,
            evseId
          )
        }
      })
      .catch((error: unknown) => {
        logger.error(
          `${chargingStation.logPrefix()} ${moduleName}.scheduleTransactionEventQueueDrain: Error draining queued TransactionEvents:`,
          error
        )
      })
  }

  private static selectClockAlignedPhysicalMeterValueSource (
    meterValue: OCPP20MeterValue,
    sharedIntervalSamples: OCPP20SampledValue[],
    stationIntervalRatio: number,
    useInitialActiveIntervalObservation: boolean,
    sharedEvseEnergyOwnerConnectorId: number | undefined,
    connectorId: number,
    transactionId: number | string | undefined
  ): OCPP20MeterValue {
    const filterIntervalSamples = (source: OCPP20MeterValue): OCPP20MeterValue => ({
      ...source,
      sampledValue: source.sampledValue.filter(
        sample => sample.measurand !== OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL
      ),
    })
    if (useInitialActiveIntervalObservation) {
      return filterIntervalSamples(meterValue)
    }
    if (
      sharedEvseEnergyOwnerConnectorId != null &&
      connectorId !== sharedEvseEnergyOwnerConnectorId
    ) {
      return filterIntervalSamples(meterValue)
    }
    if (isNotEmptyArray(sharedIntervalSamples)) {
      return {
        ...meterValue,
        sampledValue: [
          ...meterValue.sampledValue.filter(
            sample => sample.measurand !== OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL
          ),
          ...sharedIntervalSamples,
        ],
      }
    }
    if (transactionId != null) {
      return {
        ...meterValue,
        sampledValue: meterValue.sampledValue.map(sample =>
          sample.measurand === OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL
            ? { ...sample, value: roundTo(sample.value * stationIntervalRatio, 2) }
            : sample
        ),
      }
    }
    return meterValue
  }

  /**
   * Sends one pre-built TransactionEvent and applies the OCPP E13 retry policy
   * without rebuilding it, preserving its timestamp and sequence number.
   * @param chargingStation - Target charging station
   * @param request - Immutable TransactionEvent payload to send
   * @param requestParams - Transport behavior overrides
   * @param lifecycleAbortSignal - Lifecycle generation governing this delivery
   * @param deliveryIsCurrent - Whether the delivery still owns its transaction context
   * @param initiallyAmbiguousSentAttempt - Whether a previous replay generation already attempted this request ambiguously
   * @returns The TransactionEvent response
   */
  private static async sendBuiltTransactionEvent (
    chargingStation: ChargingStation,
    request: OCPP20TransactionEventRequest,
    requestParams: RequestParams = {},
    lifecycleAbortSignal?: AbortSignal,
    deliveryIsCurrent?: () => boolean,
    initiallyAmbiguousSentAttempt?: boolean
  ): Promise<OCPP20TransactionEventResponse> {
    const maximumAttempts = OCPP20ServiceUtils.readBoundedVariableAsInteger(
      chargingStation,
      OCPP20ComponentName.OCPPCommCtrlr,
      OCPP20RequiredVariableName.MessageAttempts,
      3,
      OCPP20RequestCommand.TRANSACTION_EVENT
    )
    const retryIntervalMs = secondsToMilliseconds(
      OCPP20ServiceUtils.readBoundedVariableAsInteger(
        chargingStation,
        OCPP20ComponentName.OCPPCommCtrlr,
        OCPP20RequiredVariableName.MessageAttemptInterval,
        5,
        OCPP20RequestCommand.TRANSACTION_EVENT
      )
    )
    const responseTimeoutMs =
      requestParams.responseTimeoutMs ??
      secondsToMilliseconds(
        OCPP20ServiceUtils.readBoundedVariableAsInteger(
          chargingStation,
          OCPP20ComponentName.OCPPCommCtrlr,
          OCPP20RequiredVariableName.MessageTimeout,
          Constants.DEFAULT_MESSAGE_TIMEOUT_SECONDS,
          'Default'
        )
      )
    const retryTally: BuiltTransactionEventRetryTally = {
      hadAmbiguousSentAttempt: initiallyAmbiguousSentAttempt === true,
      hadConfirmedRejectedAttempt: false,
    }
    for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
      const response = await OCPP20ServiceUtils.sendBuiltTransactionEventAttempt(
        chargingStation,
        request,
        requestParams,
        responseTimeoutMs,
        retryTally,
        attempt,
        maximumAttempts,
        retryIntervalMs,
        lifecycleAbortSignal,
        deliveryIsCurrent
      )
      if (response != null) {
        return response
      }
    }
    throw new TransactionEventDeliveryError(
      'exhausted',
      new OCPPError(
        ErrorType.GENERIC_ERROR,
        'TransactionEvent retry loop exhausted unexpectedly',
        OCPP20RequestCommand.TRANSACTION_EVENT
      )
    )
  }

  /**
   * Sends one attempt of the TransactionEvent retry sequence.
   * @param chargingStation - Target charging station
   * @param request - Immutable TransactionEvent payload to send
   * @param requestParams - Transport behavior overrides
   * @param responseTimeoutMs - Response timeout for this attempt
   * @param retryTally - Ambiguity and rejection state accumulated across attempts
   * @param attempt - Current 1-based attempt number
   * @param maximumAttempts - Total attempts allowed
   * @param retryIntervalMs - Delay before the next retry
   * @param lifecycleAbortSignal - Lifecycle generation governing this delivery
   * @param deliveryIsCurrent - Whether the delivery still owns its transaction context
   * @returns The response on success, `undefined` when a retry should follow
   */
  private static async sendBuiltTransactionEventAttempt (
    chargingStation: ChargingStation,
    request: OCPP20TransactionEventRequest,
    requestParams: RequestParams,
    responseTimeoutMs: number,
    retryTally: BuiltTransactionEventRetryTally,
    attempt: number,
    maximumAttempts: number,
    retryIntervalMs: number,
    lifecycleAbortSignal?: AbortSignal,
    deliveryIsCurrent?: () => boolean
  ): Promise<OCPP20TransactionEventResponse | undefined> {
    if (isAbortSignalAborted(lifecycleAbortSignal) || deliveryIsCurrent?.() === false) {
      throw new TransactionEventDeliveryError(
        'aborted',
        new OCPPError(
          ErrorType.GENERIC_ERROR,
          'TransactionEvent delivery aborted before send',
          OCPP20RequestCommand.TRANSACTION_EVENT
        ),
        retryTally.hadConfirmedRejectedAttempt && !retryTally.hadAmbiguousSentAttempt,
        !retryTally.hadConfirmedRejectedAttempt && !retryTally.hadAmbiguousSentAttempt
      )
    }
    const sendState: BuiltTransactionEventSendState = {
      confirmedRejected: false,
      responseReceived: false,
      sent: false,
      transportErrorAmbiguous: false,
      transportErrorReported: false,
    }
    try {
      return await chargingStation.ocppRequestService.requestHandler<
        OCPP20TransactionEventRequest,
        OCPP20TransactionEventResponse
      >(chargingStation, OCPP20RequestCommand.TRANSACTION_EVENT, request, {
        ...requestParams,
        onError: (error, isCallError) => {
          if (isCallError) sendState.confirmedRejected = true
          requestParams.onError?.(error, isCallError)
        },
        onMessageSent: () => {
          sendState.sent = true
          requestParams.onMessageSent?.()
        },
        onResponseReceived: () => {
          sendState.responseReceived = true
          requestParams.onResponseReceived?.()
        },
        onTransportError: (error, deliveryAmbiguous) => {
          sendState.transportErrorAmbiguous ||= deliveryAmbiguous
          sendState.transportErrorReported = true
          requestParams.onTransportError?.(error, deliveryAmbiguous)
        },
        rawPayload: true,
        responseTimeoutMs,
        skipBufferingOnError: requestParams.skipBufferingOnError ?? false,
        throwError: true,
      })
    } catch (error) {
      await OCPP20ServiceUtils.handleBuiltTransactionEventSendFailure(
        chargingStation,
        error,
        sendState,
        {
          attempt,
          deliveryIsCurrent,
          lifecycleAbortSignal,
          maximumAttempts,
          retryIntervalMs,
          retryTally,
        }
      )
    }
    return undefined
  }

  private static async sendClockAlignedPendingMeterValuesRequest (
    chargingStation: ChargingStation,
    sendState: ClockAlignedMeterValuesSendState,
    pending: PendingClockAlignedMeterValuesRequest,
    responseState: ClockAlignedRequestResponseState
  ): Promise<void> {
    await chargingStation.ocppRequestService.requestHandler<
      OCPP20MeterValuesRequest,
      OCPP20MeterValuesResponse
    >(chargingStation, OCPP20RequestCommand.METER_VALUES, pending.request, {
      onError: (_error, isCallError) => {
        if (isCallError) responseState.confirmedRejected = true
      },
      onMessageSent: () => {
        responseState.sent = true
      },
      onResponseReceived: () => {
        responseState.received = true
      },
      onTransportError: (_error, deliveryAmbiguous) => {
        responseState.transportErrorAmbiguous ||= deliveryAmbiguous
        responseState.transportErrorClassified = true
      },
      responseTimeoutMs: pending.responseTimeoutMs,
      skipBufferingOnError: true,
      throwError: true,
      triggerMessage: pending.triggerMessage,
    })
    settlePendingClockAlignedRequest(chargingStation, sendState, pending, false)
  }

  private static async sendQueuedTransactionEventInFlight (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queuedEvent: QueuedTransactionEvent,
    eventConnectorId: number,
    eventEvseId: number | undefined,
    responseTimeoutMs: number,
    deliveryAttempt: QueuedTransactionEventDeliveryAttempt,
    lifecycleAbortSignal?: AbortSignal
  ): Promise<void> {
    OCPP20ServiceUtils.replayedTransactionEventRequests.add(queuedEvent.request)
    OCPP20ServiceUtils.replayedTransactionEventOwners.set(queuedEvent.request, {
      connectorId: eventConnectorId,
      evseId: eventEvseId ?? eventConnectorId,
    })
    setTransactionEventQueueInFlight(connectorStatus, queuedEvent)
    try {
      await OCPP20ServiceUtils.sendBuiltTransactionEvent(
        chargingStation,
        queuedEvent.request,
        {
          responseTimeoutMs,
          skipBufferingOnError: true,
        },
        lifecycleAbortSignal,
        undefined,
        !deliveryAttempt.attempted && queuedEvent.deliveryAttempted === true
      )
    } finally {
      OCPP20ServiceUtils.clearQueuedTransactionEventInFlightStateIfCurrent(
        chargingStation,
        connectorStatus,
        queuedEvent,
        lifecycleAbortSignal
      )
    }
  }

  /**
   * Sends a TransactionEvent to the CSMS, draining predecessors first.
   * @param chargingStation - Target charging station.
   * @param eventType - Lifecycle event type (Started/Updated/Ended).
   * @param triggerReason - Reason that triggered the event.
   * @param connectorId - Connector the event belongs to.
   * @param transactionId - Transaction identifier.
   * @param options - Event payload options (`Omit<OCPP20TransactionEventOptions, 'eventType'>`).
   * @param tailOptions - Terminal delivery knobs.
   * @param tailOptions.endedPredecessors - Ended-event predecessors captured for replay.
   * @param tailOptions.preparedMeterValueDelivery - Pre-bound MeterValue delivery for this event.
   * @param tailOptions.queueBeforeDelivery - Enqueue before attempting delivery.
   * @param tailOptions.requestParams - Optional request parameters for the send.
   * @param tailOptions.startedOwnership - Started-transaction ownership state.
   * @param tailOptions.terminalDeliveryAbortSignal - Abort signal for the terminal delivery attempt.
   * @param tailOptions.terminalDeliveryIsCurrent - Returns whether the terminal delivery is still current.
   * @returns The CSMS response for the event.
   */
  private static async sendTransactionEventWithPredecessors (
    chargingStation: ChargingStation,
    eventType: OCPP20TransactionEventEnumType,
    triggerReason: OCPP20TriggerReasonEnumType,
    connectorId: number,
    transactionId: string,
    options: Omit<OCPP20TransactionEventOptions, 'eventType'> = {},
    tailOptions: {
      endedPredecessors?: EndedTransactionEventPredecessors
      preparedMeterValueDelivery?: TransactionMeterValueDelivery
      queueBeforeDelivery?: boolean
      requestParams?: RequestParams
      startedOwnership?: 'pending' | 'starting'
      terminalDeliveryAbortSignal?: AbortSignal
      terminalDeliveryIsCurrent?: () => boolean
    } = {}
  ): Promise<OCPP20TransactionEventResponse> {
    const {
      endedPredecessors,
      preparedMeterValueDelivery,
      queueBeforeDelivery = false,
      requestParams,
      startedOwnership,
      terminalDeliveryAbortSignal,
      terminalDeliveryIsCurrent,
    } = tailOptions
    const lifecycleAbortSignal = chargingStation.lifecycleAbortSignal
    let publicKeyDeliveryToken: PublicKeyDeliveryToken | undefined
    let transactionMeterValueDelivery = preparedMeterValueDelivery
    try {
      const evseId = typeof options.evseId === 'number' ? options.evseId : undefined
      const connectorStatus = OCPP20ServiceUtils.getTransactionEventConnectorStatus(
        chargingStation,
        connectorId,
        evseId
      )
      const optionMeterValues = (options as { meterValue?: OCPP20MeterValue[] }).meterValue
      const optionMeterValuesCarryPublicKey =
        optionMeterValues?.some(meterValue =>
          meterValue.sampledValue.some(sampledValue =>
            isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
          )
        ) === true
      publicKeyDeliveryToken = claimPublicKeyDelivery(
        connectorStatus,
        transactionId,
        optionMeterValues ?? options,
        optionMeterValuesCarryPublicKey
      )
      const isReservedTriggeredDelivery =
        eventType === OCPP20TransactionEventEnumType.Updated &&
        triggerReason === OCPP20TriggerReasonEnumType.Trigger &&
        OCPP20ServiceUtils.triggeredTransactionEventReservations
          .get(connectorStatus)
          ?.has(transactionId) === true
      const queuedBehindTransactionEventDelivery =
        !isReservedTriggeredDelivery &&
        eventType === OCPP20TransactionEventEnumType.Updated &&
        OCPP20ServiceUtils.transactionEventSendChains.has(connectorStatus)
      if (
        eventType === OCPP20TransactionEventEnumType.Updated &&
        isTransactionEnding(connectorStatus) &&
        !isReservedTriggeredDelivery
      ) {
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Dropping TransactionEvent(Updated) after transaction ending started`
        )
        releasePublicKeyDelivery(publicKeyDeliveryToken)
        if (queueBeforeDelivery) {
          transactionMeterValueDelivery?.settle(true)
          transactionMeterValueDelivery = undefined
        }
        return { idTokenInfo: undefined }
      }
      if (
        eventType === OCPP20TransactionEventEnumType.Updated &&
        isNotEmptyArray(optionMeterValues) &&
        transactionMeterValueDelivery == null
      ) {
        transactionMeterValueDelivery = TransactionMeterValueDeliveryBarrier.begin(
          connectorStatus,
          transactionId
        )
      }

      const context: SendTransactionEventContext = {
        chargingStation,
        connectorId,
        connectorStatus,
        endedPredecessors,
        eventType,
        evseId,
        options,
        get publicKeyDeliveryToken () {
          return publicKeyDeliveryToken
        },
        set publicKeyDeliveryToken (value) {
          publicKeyDeliveryToken = value
        },
        requestParams,
        startedOwnership,
        terminalDeliveryAbortSignal,
        terminalDeliveryIsCurrent,
        transactionId,
        get transactionMeterValueDelivery () {
          return transactionMeterValueDelivery
        },
        set transactionMeterValueDelivery (value) {
          transactionMeterValueDelivery = value
        },
        triggerReason,
      }
      if (queueBeforeDelivery) {
        return await OCPP20ServiceUtils.deliverEagerTransactionEvent(context)
      }

      const performDelivery = async (
        previousDelivery?: Promise<unknown>
      ): Promise<OCPP20TransactionEventResponse> => {
        OCPP20ServiceUtils.assertTransactionEventDeliveryCanStart(context, publicKeyDeliveryToken)
        const transactionOwnedWhenQueued =
          connectorStatus.transactionId?.toString() === transactionId
        if (queuedBehindTransactionEventDelivery) await Promise.resolve()
        const webSocketOpen = chargingStation.isWebSocketConnectionOpened()
        const canSend = webSocketOpen && chargingStation.inAcceptedState()
        if (
          OCPP20ServiceUtils.dropNonBufferedTransactionEvent(
            context,
            canSend,
            publicKeyDeliveryToken
          )
        ) {
          return { idTokenInfo: undefined }
        }
        const state = OCPP20ServiceUtils.createTransactionEventDeliveryState(context, {
          isReservedTriggeredDelivery,
          lifecycleAbortSignal,
          queuedBehindTransactionEventDelivery,
          transactionOwnedWhenQueued,
          webSocketOpen,
        })
        if (!canSend) {
          const queuedEvent = OCPP20ServiceUtils.queueUnavailableTransactionEvent(state)
          if (eventType === OCPP20TransactionEventEnumType.Ended) {
            try {
              await OCPP20ServiceUtils.persistTerminalEventQueue(
                chargingStation,
                terminalDeliveryAbortSignal,
                terminalDeliveryIsCurrent
              )
            } catch (error: unknown) {
              OCPP20ServiceUtils.handleTerminalTransactionEventPersistenceFailure(
                state,
                queuedEvent,
                error
              )
            }
            await OCPP20ServiceUtils.waitForPreviousTransactionEventDelivery(previousDelivery)
            OCPP20ServiceUtils.finishUnavailableEndedTransactionEventPersistence(state, queuedEvent)
          }
          return { idTokenInfo: undefined }
        }
        const stagedEndedEvent = OCPP20ServiceUtils.prepareOnlineEndedTransactionEvent(state)
        if (stagedEndedEvent != null) {
          try {
            await OCPP20ServiceUtils.persistTerminalEventQueue(
              chargingStation,
              terminalDeliveryAbortSignal,
              terminalDeliveryIsCurrent
            )
          } catch (error: unknown) {
            OCPP20ServiceUtils.handleTerminalTransactionEventPersistenceFailure(
              state,
              state.stagedEvent,
              error
            )
          }
          OCPP20ServiceUtils.finishOnlineEndedTransactionEventPersistence(state, stagedEndedEvent)
        }
        if (eventType === OCPP20TransactionEventEnumType.Ended) {
          await OCPP20ServiceUtils.waitForPreviousTransactionEventDelivery(previousDelivery)
        }
        if (OCPP20ServiceUtils.queueTransactionEventBehindActiveDelivery(state)) {
          return { idTokenInfo: undefined }
        }
        logger.debug(
          `${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Sending TransactionEvent for trigger ${triggerReason}`
        )
        state.deliveryPending = true
        OCPP20ServiceUtils.incrementPendingTransactionEventDelivery(connectorStatus, transactionId)
        try {
          return await OCPP20ServiceUtils.deliverPreparedTransactionEvent(state)
        } finally {
          OCPP20ServiceUtils.finishPendingTransactionEventDelivery(state)
        }
      }
      return isReservedTriggeredDelivery || queuedBehindTransactionEventDelivery
        ? await performDelivery()
        : await OCPP20ServiceUtils.serializeTransactionEventDelivery(
          connectorStatus,
          performDelivery,
          eventType === OCPP20TransactionEventEnumType.Ended
        )
    } catch (error) {
      if (OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
        releasePublicKeyDelivery(publicKeyDeliveryToken)
      }
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.sendTransactionEvent: Failed to send TransactionEvent:`,
        error
      )
      throw error
    } finally {
      transactionMeterValueDelivery?.settle()
    }
  }

  private static async serializeTransactionEventDelivery<T>(
    connectorStatus: ConnectorStatus,
    operation: (previous?: Promise<unknown>) => Promise<T>,
    stageBeforePrevious = false
  ): Promise<T> {
    const previous = OCPP20ServiceUtils.transactionEventSendChains.get(connectorStatus)
    const { promise, resolve } = Promise.withResolvers<undefined>()
    OCPP20ServiceUtils.transactionEventSendChains.set(connectorStatus, promise)
    try {
      if (!stageBeforePrevious && previous != null) {
        await previous.catch(() => undefined)
      }
      return await operation(stageBeforePrevious ? previous : undefined)
    } finally {
      resolve(undefined)
      if (OCPP20ServiceUtils.transactionEventSendChains.get(connectorStatus) === promise) {
        OCPP20ServiceUtils.transactionEventSendChains.delete(connectorStatus)
      }
    }
  }

  private static setConnectorStatusFromAvailability (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus
  ): void {
    connectorStatus.status =
      chargingStation.isChargingStationAvailable() &&
      connectorStatus.availability === AvailabilityType.Operative
        ? OCPP20ConnectorStatusEnumType.Available
        : OCPP20ConnectorStatusEnumType.Unavailable
  }

  private static async settleDeliveredQueuedTransactionEvent (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    queue: QueuedTransactionEvent[],
    queuedEvent: QueuedTransactionEvent,
    eventConnectorId: number,
    eventEvseId: number | undefined,
    deliveryAttempt: QueuedTransactionEventDeliveryAttempt,
    drainState: QueuedTransactionEventDrainState,
    lifecycleAbortSignal?: AbortSignal
  ): Promise<boolean> {
    if (!OCPP20ServiceUtils.isLifecycleGenerationCurrent(chargingStation, lifecycleAbortSignal)) {
      return true
    }
    retainPublicKeyDelivery(deliveryAttempt.publicKeyDeliveryToken)
    if (queue[0] !== queuedEvent) return false
    shiftBoundedTransactionEvent(connectorStatus)
    OCPP20ServiceUtils.settleQueuedTransactionMeterValueDelivery(queuedEvent, false)
    drainState.queueChanged = true
    if (queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Ended) {
      return OCPP20ServiceUtils.cleanupEndedQueuedTransactionEvent(
        chargingStation,
        connectorStatus,
        eventConnectorId,
        eventEvseId,
        queuedEvent.request.transactionInfo.transactionId,
        drainState,
        lifecycleAbortSignal
      )
    }
    if (
      await OCPP20ServiceUtils.reconcileExhaustedStartedTransaction(
        chargingStation,
        eventConnectorId,
        connectorStatus,
        queuedEvent.request.transactionInfo.transactionId,
        eventEvseId
      )
    ) {
      drainState.queueChanged = false
    }
    return false
  }

  private static settleQueuedTransactionMeterValueDelivery (
    queuedEvent: QueuedTransactionEvent,
    definitivelyRejected: boolean
  ): void {
    const delivery = OCPP20ServiceUtils.transactionMeterValueDeliveries.get(queuedEvent)
    if (delivery == null) return
    OCPP20ServiceUtils.transactionMeterValueDeliveries.delete(queuedEvent)
    delivery.settle(definitivelyRejected)
  }

  private static shouldRetainTransactionEventDelivery (
    error: unknown
  ): error is TransactionEventDeliveryError {
    return (
      error instanceof TransactionEventDeliveryError &&
      (error.outcome === 'aborted' ||
        error.outcome === 'offline' ||
        error.outcome === 'response-handling-failed' ||
        error.outcome === 'write-ahead-failed' ||
        error.definitelyUnsent)
    )
  }

  /**
   * Stops a transaction on a connector and emits the final TransactionEvent.
   * @param chargingStation - Target charging station.
   * @param options - Termination knobs.
   * @param options.connectorId - Connector to terminate on.
   * @param options.connectorStatus - Connector status snapshot to terminate.
   * @param options.evseId - EVSE identifier; `undefined` means no explicit EVSE (the connector is located locally by id).
   * @param options.operation - Stop-transaction operation being performed.
   * @param options.stoppedReason - Reason the transaction was stopped.
   * @param options.transactionId - Transaction identifier being terminated.
   * @param options.triggerReason - Reason that triggered the termination.
   * @returns The CSMS response for the terminating event.
   */
  private static async terminateTransaction (
    chargingStation: ChargingStation,
    options: {
      connectorId: number
      connectorStatus: ConnectorStatus
      evseId: number | undefined
      operation: StopTransactionOperation
      stoppedReason: OCPP20ReasonEnumType
      transactionId: string
      triggerReason: OCPP20TriggerReasonEnumType
    }
  ): Promise<OCPP20TransactionEventResponse> {
    const {
      connectorId,
      connectorStatus,
      evseId,
      operation,
      stoppedReason,
      transactionId,
      triggerReason,
    } = options
    const transactionEndingAtEntry = connectorStatus.transactionEnding
    const transactionUpdatedSamplerRunning =
      connectorStatus.transactionUpdatedMeterValuesSetInterval != null
    connectorStatus.transactionEnding = true
    OCPP20ServiceUtils.stopUpdatedMeterValues(chargingStation, connectorId, evseId)
    await OCPP20ServiceUtils.waitForTransactionEventDelivery(connectorStatus)
    const meterValueDependencies = await TransactionMeterValueDeliveryBarrier.wait(
      connectorStatus,
      transactionId
    )
    const operationOwnsTransaction = (): boolean => {
      if (
        operation.cancellationController.signal.aborted ||
        chargingStation.lifecycleAbortSignal.aborted
      ) {
        return false
      }
      try {
        return (
          chargingStation.getConnectorStatus(connectorId, evseId) === connectorStatus &&
          connectorStatus.transactionId?.toString() === transactionId &&
          OCPP20ServiceUtils.stopTransactionOperations.get(connectorStatus) === operation
        )
      } catch {
        return false
      }
    }
    if (!operationOwnsTransaction()) {
      throw new OCPPError(
        ErrorType.GENERIC_ERROR,
        `${chargingStation.logPrefix()} ${moduleName}.terminateTransaction: Transaction ${transactionId} no longer owns connector ${connectorId.toString()}`,
        OCPP20RequestCommand.TRANSACTION_EVENT
      )
    }
    const checkpoint = captureTransactionTerminationCheckpoint(
      connectorStatus,
      transactionEndingAtEntry,
      transactionUpdatedSamplerRunning
    )
    let preparedIntervalCarry: Record<string, number> | undefined
    let preparedPublicKeySentInTransaction: boolean | undefined
    let terminalPayloadPrepared = false
    const computeRetryIntervalCarry = (): Record<string, number> => {
      const retryIntervalCarry = {
        ...checkpoint.transactionEnergyActiveImportIntervalCarry,
      }
      if (preparedIntervalCarry != null) {
        for (const [key, currentValue] of Object.entries(
          connectorStatus.transactionEnergyActiveImportIntervalCarry ?? {}
        )) {
          const addedAfterPreparation = currentValue - (preparedIntervalCarry[key] ?? 0)
          if (Number.isFinite(addedAfterPreparation) && addedAfterPreparation > 0) {
            retryIntervalCarry[key] = (retryIntervalCarry[key] ?? 0) + addedAfterPreparation
          }
        }
      }
      return retryIntervalCarry
    }
    const restoreRetrySensitiveState = (restartSamplers = true): void => {
      connectorStatus.publicKeySentInTransaction =
        terminalPayloadPrepared &&
        connectorStatus.publicKeySentInTransaction !== preparedPublicKeySentInTransaction
          ? connectorStatus.publicKeySentInTransaction
          : checkpoint.publicKeySentInTransaction
      connectorStatus.transactionEnding = checkpoint.transactionEnding
      connectorStatus.transactionEvseSent = checkpoint.transactionEvseSent
      connectorStatus.transactionIdTokenSent = checkpoint.transactionIdTokenSent
      connectorStatus.transactionSeqNo = checkpoint.transactionSeqNo
      if (checkpoint.transactionEndedMeterValues == null) {
        delete connectorStatus.transactionEndedMeterValues
      } else {
        connectorStatus.transactionEndedMeterValues = clone(checkpoint.transactionEndedMeterValues)
      }
      if (checkpoint.transactionEnergyActiveImportIntervalBaselines == null) {
        delete connectorStatus.transactionEnergyActiveImportIntervalBaselines
      } else {
        connectorStatus.transactionEnergyActiveImportIntervalBaselines = {
          ...checkpoint.transactionEnergyActiveImportIntervalBaselines,
        }
      }
      const retryIntervalCarry = computeRetryIntervalCarry()
      if (isEmpty(retryIntervalCarry)) {
        delete connectorStatus.transactionEnergyActiveImportIntervalCarry
      } else {
        connectorStatus.transactionEnergyActiveImportIntervalCarry = retryIntervalCarry
      }
      if (
        restartSamplers &&
        checkpoint.transactionEndedSamplerRunning &&
        connectorStatus.transactionEndedMeterValuesSetInterval == null
      ) {
        OCPP20ServiceUtils.startEndedMeterValues(
          chargingStation,
          connectorId,
          OCPP20ServiceUtils.getTxEndedInterval(chargingStation),
          evseId
        )
      }
      if (
        restartSamplers &&
        checkpoint.transactionUpdatedSamplerRunning &&
        connectorStatus.transactionUpdatedMeterValuesSetInterval == null
      ) {
        OCPP20ServiceUtils.startUpdatedMeterValues(
          chargingStation,
          connectorId,
          OCPP20ServiceUtils.getTxUpdatedInterval(chargingStation),
          evseId
        )
      }
    }
    operation.restoreRetrySensitiveState = () => {
      restoreRetrySensitiveState(false)
    }

    let response: OCPP20TransactionEventResponse
    try {
      this.stopEndedMeterValues(chargingStation, connectorId, evseId)
      const endedMeterValues = this.buildTransactionEndedMeterValues(
        chargingStation,
        connectorId,
        transactionId,
        evseId
      )
      terminalPayloadPrepared = true
      preparedIntervalCarry =
        connectorStatus.transactionEnergyActiveImportIntervalCarry == null
          ? undefined
          : { ...connectorStatus.transactionEnergyActiveImportIntervalCarry }
      preparedPublicKeySentInTransaction = connectorStatus.publicKeySentInTransaction
      response = await this.sendTransactionEventWithPredecessors(
        chargingStation,
        OCPP20TransactionEventEnumType.Ended,
        triggerReason,
        connectorId,
        transactionId,
        {
          evseId,
          meterValue: isNotEmptyArray(endedMeterValues) ? endedMeterValues : undefined,
          stoppedReason,
        },
        {
          endedPredecessors: {
            dependencies: meterValueDependencies,
            onPersisted: queuedEvent => {
              if (!operationOwnsTransaction()) return
              delete operation.restorePreDurableEndedQueue
              operation.durableEndedEvent = queuedEvent
            },
            onRolledBack: () => {
              delete operation.restorePreDurableEndedQueue
            },
            onStaging: restoreQueue => {
              if (operationOwnsTransaction()) operation.restorePreDurableEndedQueue = restoreQueue
            },
          },
          terminalDeliveryAbortSignal: operation.cancellationController.signal,
          terminalDeliveryIsCurrent: operationOwnsTransaction,
        }
      )
    } catch (error) {
      if (this.isRetrySensitiveTerminationFailure(error, terminalPayloadPrepared)) {
        await this.restoreRetrySensitiveTerminationState(chargingStation, {
          ownsTransaction: operationOwnsTransaction,
          restoreRetrySensitiveState,
        })
      } else {
        await this.cleanupAndRetainEndedTransactionEvent(chargingStation, {
          connectorId,
          connectorStatus,
          evseId,
          ownsTransaction: operationOwnsTransaction,
          transactionId,
        })
      }
      throw error
    }

    if (
      isNotEmptyArray(meterValueDependencies) &&
      hasQueuedEndedTransactionEvent(connectorStatus, transactionId)
    ) {
      return response
    }

    if (operationOwnsTransaction()) {
      await OCPP20ServiceUtils.cleanupEndedTransaction(
        chargingStation,
        connectorId,
        connectorStatus,
        evseId,
        transactionId
      )
    }

    return response
  }

  /**
   * Tracks the saturation state of a TransactionEvent queue after an enqueue.
   * @param chargingStation - Target charging station
   * @param connectorStatus - Connector owning the transaction queue
   * @param result - Bounded enqueue result for the connector queue
   */
  private static trackTransactionEventQueueSaturation (
    chargingStation: ChargingStation,
    connectorStatus: ConnectorStatus,
    result: EnqueuedTransactionEventQueue
  ): void {
    if (
      (isNotEmptyArray(result.removedEvents) || result.overLimit) &&
      !OCPP20ServiceUtils.saturatedTransactionEventQueues.has(connectorStatus)
    ) {
      OCPP20ServiceUtils.saturatedTransactionEventQueues.add(connectorStatus)
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.trackTransactionEventQueueSaturation: TransactionEvent queue reached its compaction target; ${result.overLimit ? 'retaining required lifecycle records above the target' : 'decimating intermediate updates or Ended meter data'}`
      )
    } else if (!result.overLimit && !isNotEmptyArray(result.removedEvents)) {
      OCPP20ServiceUtils.saturatedTransactionEventQueues.delete(connectorStatus)
    }
  }

  /**
   * Copies the public key onto the first queued event able to carry it.
   * @param connectorStatus - Connector owning the transaction queue and reservation
   * @param transactionId - Transaction the queued events belong to
   * @param remainingEvents - Queued events of the rejected transaction
   * @param publicKey - Public key copied onto the selected event
   * @param token - Exact active-transaction delivery ownership, if one exists
   * @returns Whether a queued event completed the transfer or kept the ownership
   */
  private static transferPublicKeyToQueuedEvent (
    connectorStatus: ConnectorStatus,
    transactionId: string,
    remainingEvents: QueuedTransactionEvent[],
    publicKey: string,
    token: PublicKeyDeliveryToken | undefined
  ): boolean {
    const reservationIsActive = connectorStatus.transactionId?.toString() === transactionId
    for (const queuedEvent of remainingEvents) {
      if (!this.isPublicKeyTransferTarget(queuedEvent)) continue
      const nextSignedMeterValue = queuedEvent.request.meterValue
        ?.flatMap(meterValue => meterValue.sampledValue)
        .map(getMutableSignedMeterValue)
        .find(signedMeterValue => signedMeterValue != null)
      if (nextSignedMeterValue == null) continue
      if (reservationIsActive && token == null) return true
      const replacementToken = transferPublicKeyDelivery(token, queuedEvent.request)
      if (token != null && replacementToken == null) return true
      nextSignedMeterValue.publicKey = publicKey
      invalidateTransactionEventQueueAccounting(connectorStatus)
      retainPublicKeyDelivery(replacementToken)
      return true
    }
    return false
  }

  /**
   * Preserves a definitively rejected OncePerTransaction public key exactly once: an
   * existing queued copy wins, otherwise the next valid signed event receives it. Malformed
   * signing metadata is never copied; its active transaction reservation is reopened instead.
   * @param connectorStatus - Connector owning the transaction queue and reservation
   * @param rejectedRequest - Rejected event that carried the reserved public key
   * @param token - Exact active-transaction delivery ownership, if one exists
   * @param allowPayloadMutation - Whether the key may be copied into a queued payload
   */
  private static transferRejectedTransactionEventPublicKey (
    connectorStatus: ConnectorStatus,
    rejectedRequest: OCPP20TransactionEventRequest,
    token: PublicKeyDeliveryToken | undefined,
    allowPayloadMutation = true
  ): void {
    const rejectedSamples =
      rejectedRequest.meterValue?.flatMap(meterValue => meterValue.sampledValue) ?? []
    const rawPublicKey = rejectedSamples
      .map(getRawSignedMeterValuePublicKey)
      .find(key => isNotEmptyString(key))
    const publicKey = rejectedSamples
      .map(sampledValue => getMutableSignedMeterValue(sampledValue)?.publicKey)
      .find(key => isNotEmptyString(key))
    if (rawPublicKey == null || publicKey == null) {
      releasePublicKeyDelivery(token)
      return
    }

    const transactionId = rejectedRequest.transactionInfo.transactionId
    const remainingEvents = (connectorStatus.transactionEventQueue ?? []).filter(
      queuedEvent => queuedEvent.request.transactionInfo.transactionId === transactionId
    )
    const retainedCarrier = this.findRetainedPublicKeyCarrier(remainingEvents, transactionId)
    if (retainedCarrier != null) {
      if (token != null) {
        retainPublicKeyDelivery(transferPublicKeyDelivery(token, retainedCarrier))
      }
      return
    }
    if (!allowPayloadMutation) {
      releasePublicKeyDelivery(token)
      return
    }

    if (
      !this.transferPublicKeyToQueuedEvent(
        connectorStatus,
        transactionId,
        remainingEvents,
        publicKey,
        token
      )
    ) {
      releasePublicKeyDelivery(token)
    }
  }

  private static async waitForPreviousTransactionEventDelivery (
    previousDelivery: Promise<unknown> | undefined
  ): Promise<void> {
    if (previousDelivery != null) await previousDelivery.catch(() => undefined)
  }
}

/**
 * Logs and throws a buildTransactionEvent failure.
 * @param chargingStation - Charging station instance
 * @param errorType - OCPP error type
 * @param message - Error message
 */
function throwTransactionEventBuildError (
  chargingStation: ChargingStation,
  errorType: ErrorType,
  message: string
): never {
  logger.error(`${chargingStation.logPrefix()} ${moduleName}.buildTransactionEvent: ${message}`)
  throw new OCPPError(errorType, message)
}

const assertTransactionEventIdentityConsistency = (
  chargingStation: ChargingStation,
  commandParams: OCPP20TransactionEventOptions
): void => {
  const inputEvse = commandParams.evse
  if (
    commandParams.evseId != null &&
    inputEvse?.id != null &&
    commandParams.evseId !== inputEvse.id
  ) {
    throwTransactionEventBuildError(
      chargingStation,
      ErrorType.PROPERTY_CONSTRAINT_VIOLATION,
      `Conflicting EVSE IDs ${commandParams.evseId.toString()} and ${inputEvse.id.toString()}`
    )
  }
  if (
    commandParams.connectorId != null &&
    inputEvse?.connectorId != null &&
    commandParams.connectorId !== inputEvse.connectorId
  ) {
    throwTransactionEventBuildError(
      chargingStation,
      ErrorType.PROPERTY_CONSTRAINT_VIOLATION,
      `Conflicting connector IDs ${commandParams.connectorId.toString()} and ${inputEvse.connectorId.toString()}`
    )
  }
}

const resolveEvseIdForConnector = (
  chargingStation: ChargingStation,
  suppliedConnectorId: number
): number => {
  const matchingEvseIds = [
    ...new Set(
      chargingStation
        .iterateConnectors()
        .filter(candidate => candidate.connectorId === suppliedConnectorId)
        .map(candidate => candidate.evseId)
        .filter((candidateEvseId): candidateEvseId is number => candidateEvseId != null)
    ),
  ]
  if (matchingEvseIds.length !== 1) {
    throwTransactionEventBuildError(
      chargingStation,
      ErrorType.PROPERTY_CONSTRAINT_VIOLATION,
      isEmpty(matchingEvseIds)
        ? `Cannot find EVSE ID for connector ${suppliedConnectorId.toString()}`
        : `Connector ${suppliedConnectorId.toString()} is ambiguous without an EVSE ID`
    )
  }
  return matchingEvseIds[0]
}

const resolveTransactionEventTarget = (
  chargingStation: ChargingStation,
  commandParams: OCPP20TransactionEventOptions
): { connectorId: number; connectorStatus: ConnectorStatus; evseId: number } => {
  const inputEvse = commandParams.evse
  const suppliedEvseId = commandParams.evseId ?? inputEvse?.id
  const suppliedConnectorId = commandParams.connectorId ?? inputEvse?.connectorId
  let connectorId: number
  let evseId: number
  let connectorStatus: ConnectorStatus | undefined
  if (chargingStation.hasEvses) {
    if (suppliedEvseId != null) {
      evseId = suppliedEvseId
    } else if (suppliedConnectorId != null) {
      evseId = resolveEvseIdForConnector(chargingStation, suppliedConnectorId)
    } else {
      evseId = 1
    }
    const resolvedConnectorId =
      suppliedConnectorId ?? chargingStation.getConnectorIdByEvseId(evseId)
    if (resolvedConnectorId == null) {
      throwTransactionEventBuildError(
        chargingStation,
        ErrorType.PROPERTY_CONSTRAINT_VIOLATION,
        `Cannot find a connector for EVSE ${evseId.toString()}`
      )
    }
    connectorId = resolvedConnectorId
    connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
  } else {
    connectorId = suppliedConnectorId ?? suppliedEvseId ?? 1
    evseId = suppliedEvseId ?? connectorId
    connectorStatus = chargingStation.getConnectorStatus(connectorId)
  }
  if (connectorStatus == null) {
    throwTransactionEventBuildError(
      chargingStation,
      ErrorType.PROPERTY_CONSTRAINT_VIOLATION,
      `Cannot find connector status for connector ${connectorId.toString()} on EVSE ${evseId.toString()}`
    )
  }
  return { connectorId, connectorStatus, evseId }
}

const resolveTransactionEventId = (
  chargingStation: ChargingStation,
  commandParams: OCPP20TransactionEventOptions,
  connectorStatus: ConnectorStatus,
  eventType: OCPP20TransactionEventEnumType
): string => {
  const transactionId =
    commandParams.transactionId ??
    (eventType === OCPP20TransactionEventEnumType.Ended
      ? (connectorStatus.transactionId?.toString() ?? generateUUID())
      : generateUUID())
  if (!validateIdentifierString(transactionId, 36)) {
    throwTransactionEventBuildError(
      chargingStation,
      ErrorType.PROPERTY_CONSTRAINT_VIOLATION,
      `Invalid transaction ID format (must be non-empty string ≤36 characters): ${transactionId}`
    )
  }
  return transactionId
}

const allocateTransactionEventSequenceNumber = (
  chargingStation: ChargingStation,
  connectorStatus: ConnectorStatus,
  eventType: OCPP20TransactionEventEnumType
): number => {
  const currentSeqNo = connectorStatus.transactionSeqNo
  if (
    currentSeqNo != null &&
    (!Number.isSafeInteger(currentSeqNo) ||
      currentSeqNo < 0 ||
      currentSeqNo === Number.MAX_SAFE_INTEGER ||
      (currentSeqNo === Number.MAX_SAFE_INTEGER - 1 &&
        eventType !== OCPP20TransactionEventEnumType.Ended))
  ) {
    throwTransactionEventBuildError(
      chargingStation,
      ErrorType.INTERNAL_ERROR,
      `Cannot allocate a safe transaction sequence number after ${currentSeqNo.toString()}${eventType !== OCPP20TransactionEventEnumType.Ended ? ' while reserving the final value for Ended' : ''}`
    )
  }
  const nextSeqNo = currentSeqNo == null ? 0 : currentSeqNo + 1
  connectorStatus.transactionSeqNo = nextSeqNo
  return nextSeqNo
}

// E01.FR.16: only include EVSE in first TransactionEvent
const buildTransactionEventEvse = (
  connectorStatus: ConnectorStatus,
  connectorId: number,
  evseId: number
): OCPP20EVSEType | undefined => {
  if (connectorStatus.transactionEvseSent === true) return undefined
  const evse: OCPP20EVSEType = { id: evseId }
  if (connectorId !== evseId) {
    evse.connectorId = connectorId
  }
  connectorStatus.transactionEvseSent = true
  return evse
}

const resolveTransactionEventChargingState = (
  commandParams: OCPP20TransactionEventOptions,
  eventType: OCPP20TransactionEventEnumType,
  connectorStatus: ConnectorStatus
): OCPP20ChargingStateEnumType | undefined => {
  if (commandParams.chargingState != null) {
    return commandParams.chargingState
  }
  if (eventType === OCPP20TransactionEventEnumType.Ended) {
    return undefined
  }
  return connectorStatus.transactionStarted === true
    ? OCPP20ChargingStateEnumType.Charging
    : OCPP20ChargingStateEnumType.EVConnected
}

const applyTransactionEventOptionalFields = (
  transactionEventRequest: OCPP20TransactionEventRequest,
  commandParams: OCPP20TransactionEventOptions,
  connectorStatus: ConnectorStatus
): void => {
  // E03.FR.01: Include idToken only once per transaction
  if (commandParams.idToken !== undefined && connectorStatus.transactionIdTokenSent !== true) {
    transactionEventRequest.idToken = commandParams.idToken
    connectorStatus.transactionIdTokenSent = true
  }
  if (commandParams.meterValue !== undefined && isNotEmptyArray(commandParams.meterValue)) {
    transactionEventRequest.meterValue = commandParams.meterValue
  }
  if (commandParams.cableMaxCurrent !== undefined) {
    transactionEventRequest.cableMaxCurrent = commandParams.cableMaxCurrent
  }
  if (commandParams.numberOfPhasesUsed !== undefined) {
    transactionEventRequest.numberOfPhasesUsed = commandParams.numberOfPhasesUsed
  }
  if (commandParams.offline !== undefined) {
    transactionEventRequest.offline = commandParams.offline
  }
  if (commandParams.reservationId !== undefined) {
    transactionEventRequest.reservationId = commandParams.reservationId
  }
  if (commandParams.customData !== undefined) {
    transactionEventRequest.customData = commandParams.customData
  }
}

/**
 * @param chargingStation - Charging station instance
 * @param commandParams - Transaction event request parameters
 * @returns Built TransactionEventRequest
 */
export function buildTransactionEvent (
  chargingStation: ChargingStation,
  commandParams: OCPP20TransactionEventOptions
): OCPP20TransactionEventRequest {
  const eventType = commandParams.eventType
  const defaultTriggerReason =
    eventType === OCPP20TransactionEventEnumType.Ended
      ? OCPP20TriggerReasonEnumType.RemoteStop
      : OCPP20TriggerReasonEnumType.Authorized
  const triggerReason = commandParams.triggerReason ?? defaultTriggerReason
  assertTransactionEventIdentityConsistency(chargingStation, commandParams)
  const { connectorId, connectorStatus, evseId } = resolveTransactionEventTarget(
    chargingStation,
    commandParams
  )
  const transactionId = resolveTransactionEventId(
    chargingStation,
    commandParams,
    connectorStatus,
    eventType
  )
  const seqNo = allocateTransactionEventSequenceNumber(chargingStation, connectorStatus, eventType)
  const evse = buildTransactionEventEvse(connectorStatus, connectorId, evseId)
  const transactionInfo: OCPP20TransactionType = {
    transactionId: transactionId as UUIDv4,
  }
  const chargingState = resolveTransactionEventChargingState(
    commandParams,
    eventType,
    connectorStatus
  )
  if (chargingState !== undefined) {
    transactionInfo.chargingState = chargingState
  }
  if (commandParams.stoppedReason !== undefined) {
    transactionInfo.stoppedReason = commandParams.stoppedReason
  }
  if (commandParams.remoteStartId !== undefined) {
    transactionInfo.remoteStartId = commandParams.remoteStartId
  }
  const transactionEventRequest: OCPP20TransactionEventRequest = {
    eventType,
    seqNo,
    timestamp: commandParams.timestamp ?? new Date(),
    transactionInfo,
    triggerReason,
  }
  if (evse !== undefined) {
    transactionEventRequest.evse = evse
  }
  applyTransactionEventOptionalFields(transactionEventRequest, commandParams, connectorStatus)
  logger.debug(
    `${chargingStation.logPrefix()} ${moduleName}.buildTransactionEvent: Building ${OCPP20RequestCommand.TRANSACTION_EVENT} for trigger '${triggerReason}'`
  )
  return transactionEventRequest
}
