// Partial Copyright Jerome Benoit. 2021-2025. All Rights Reserved.

/**
 * @file Connector-status helpers.
 * @description Connector-status lifecycle helpers: boot-time status
 *   resolution, connectors-map construction, connectors-map
 *   initialization, per-connector reset, authorize-state reset, and
 *   post-load rehydration. Re-exported from `./Helpers.js` so callers
 *   keep the barrel import path
 *   (`import { buildConnectorsMap, ... } from './Helpers.js'`).
 */

import type { ChargingStation } from './ChargingStation.js'

import { BaseError } from '../exception/index.js'
import {
  AvailabilityType,
  ChargingProfilePurposeType,
  type ConnectorStatus,
  ConnectorStatusEnum,
  OCPP20ComponentName,
  OCPP20ReadingContextEnumType,
  OCPP20RequiredVariableName,
  type OCPP20SampledValue,
  OCPP20TransactionEventEnumType,
  type OCPP20TransactionEventRequest,
  type QueuedTransactionEvent,
} from '../types/index.js'
import {
  clone,
  convertToDate,
  convertToInt,
  isEmpty,
  isJsonObject,
  isNotEmptyArray,
  isNotEmptyString,
  logger,
} from '../utils/index.js'
import { buildConfigKey } from './ConfigurationKeyUtils.js'
import { getSingleChargingSchedule } from './HelpersChargingProfile.js'
import { getMaxNumberOfConnectors } from './HelpersConfig.js'
import { getRepresentedTransactionIntervalEnergyWh } from './meter-values/index.js'
import {
  boundTransactionEventQueue,
  getMutableSignedMeterValue,
  getRawSignedMeterValuePublicKey,
} from './TransactionEventQueueUtils.js'

const moduleName = 'HelpersConnectorStatus'

/**
 * Boot-time connector status derivation.
 * - When the station is unavailable OR the specific connector is unavailable, returns `ConnectorStatusEnum.Unavailable`.
 * - Otherwise, when a transaction was running with a persisted `status`, returns that status so mid-transaction state survives a restart.
 * - Otherwise, when a `bootStatus` is configured on the connector, returns it.
 * - Otherwise, returns `ConnectorStatusEnum.Available` so a fresh connector boots ready to accept a session.
 * @param chargingStation - Owning charging station.
 * @param connectorId - Target connector id.
 * @param connectorStatus - Persisted connector status.
 * @returns Boot-time {@link ConnectorStatusEnum}.
 */
export const getBootConnectorStatus = (
  chargingStation: ChargingStation,
  connectorId: number,
  connectorStatus: ConnectorStatus
): ConnectorStatusEnum => {
  if (
    !chargingStation.isChargingStationAvailable() ||
    !chargingStation.isConnectorAvailable(connectorId)
  ) {
    return ConnectorStatusEnum.Unavailable
  }
  if (connectorStatus.transactionStarted === true && connectorStatus.status != null) {
    return connectorStatus.status
  }
  if (connectorStatus.bootStatus != null) {
    return connectorStatus.bootStatus
  }
  return ConnectorStatusEnum.Available
}

/**
 * Warn-and-strip pass on template-supplied connector status: a `status`
 * field on a template connector is ambiguous (should the station boot
 * into that status or observe it live?), so the field is logged and
 * removed before the connector is materialized.
 * @param connectorId - Connector id (for the warning message).
 * @param connectorStatus - Template-derived connector status to normalize in place.
 * @param logPrefix - Log prefix.
 * @param templateFile - Template file path (for the warning message).
 */
export const checkStationInfoConnectorStatus = (
  connectorId: number,
  connectorStatus: ConnectorStatus,
  logPrefix: string,
  templateFile: string
): void => {
  if (connectorStatus.status != null) {
    logger.warn(
      `${logPrefix} ${moduleName}.checkStationInfoConnectorStatus: Charging station information from template ${templateFile} with connector id ${connectorId.toString()} status configuration defined, removing it`
    )
    delete connectorStatus.status
  }
}

/**
 * Materializes a `Record<string, ConnectorStatus>` template block into a
 * numeric-keyed `Map`. Each entry is cloned so runtime mutations do not
 * leak back into the template, and each connector is normalized via
 * {@link checkStationInfoConnectorStatus} before insertion.
 * @param connectors - Template `Connectors` record.
 * @param logPrefix - Log prefix.
 * @param templateFile - Template file path (for the warning message).
 * @returns Materialized connectors map keyed by numeric connector id.
 */
export const buildConnectorsMap = (
  connectors: Record<string, ConnectorStatus>,
  logPrefix: string,
  templateFile: string
): Map<number, ConnectorStatus> => {
  const connectorsMap = new Map<number, ConnectorStatus>()
  if (getMaxNumberOfConnectors(connectors) > 0) {
    for (const [connectorKey, connectorStatus] of Object.entries(connectors)) {
      const connectorId = convertToInt(connectorKey)
      checkStationInfoConnectorStatus(connectorId, connectorStatus, logPrefix, templateFile)
      connectorsMap.set(connectorId, clone(connectorStatus))
    }
  } else {
    logger.warn(
      `${logPrefix} ${moduleName}.buildConnectorsMap: Charging station information from template ${templateFile} with no connectors, cannot build connectors map`
    )
  }
  return connectorsMap
}

/**
 * Post-materialization pass over the connectors map.
 * - Connector 0 (station scope) is normalized: `availability` set to `Operative` and `chargingProfiles` defaulted to `[]` when unset.
 * - Connector id `> 0` with `transactionStarted === true` and no live `transactionId` (or in `Finishing`): the stale transaction is dropped via the module-private `resetConnectorStatus`, and `locked` is cleared. A warning is logged.
 * - Connector id `> 0` with `transactionStarted === true` and a live `transactionId`: state is preserved and only a warning is logged.
 * - Connector id `> 0` with `transactionStarted` unset: the connector is fully initialized via the module-private `initializeConnectorStatus`.
 * @param connectors - Materialized connectors map (mutated in place).
 * @param logPrefix - Log prefix for the stale-transaction and live-transaction warnings.
 * @param defaultMaximumPower - Optional default per-connector maximum power forwarded to the connector initializer.
 */
export const initializeConnectorsMapStatus = (
  connectors: Map<number, ConnectorStatus>,
  logPrefix: string,
  defaultMaximumPower?: number
): void => {
  for (const [connectorId, connectorStatus] of connectors) {
    delete connectorStatus.transactionEnding
    if (connectorId > 0 && connectorStatus.transactionStarted === true) {
      if (
        connectorStatus.transactionId == null ||
        connectorStatus.status === ConnectorStatusEnum.Finishing
      ) {
        resetConnectorStatus(connectorStatus)
        connectorStatus.locked = false
        logger.warn(
          `${logPrefix} ${moduleName}.initializeConnectorsMapStatus: Connector id ${connectorId.toString()} at initialization has stale transaction state, resetting`
        )
      } else {
        logger.warn(
          `${logPrefix} ${moduleName}.initializeConnectorsMapStatus: Connector id ${connectorId.toString()} at initialization has a transaction started with id ${connectorStatus.transactionId.toString()}`
        )
      }
    }
    if (connectorId === 0) {
      connectorStatus.availability = AvailabilityType.Operative
      connectorStatus.chargingProfiles ??= []
    } else if (connectorId > 0 && connectorStatus.transactionStarted == null) {
      initializeConnectorStatus(connectorStatus, defaultMaximumPower)
    }
  }
}

/**
 * Clears the connector's authorization state (both local and remote)
 * and drops any pending id-tag associations. Used after a transaction
 * completes or when authorization is revoked mid-session.
 * @param connectorStatus - Target connector status to reset in place.
 */
export const resetAuthorizeConnectorStatus = (connectorStatus: ConnectorStatus): void => {
  connectorStatus.idTagLocalAuthorized = false
  connectorStatus.idTagAuthorized = false
  delete connectorStatus.localAuthorizeIdTag
  delete connectorStatus.authorizeIdTag
}

/**
 * Full connector reset: drops the transaction bookkeeping and the
 * transaction-scoped energy counter, filters out non-station-scope
 * charging profiles, and clears authorization + reservation state. The
 * physical `energyActiveImportRegisterValue` and
 * `energyActiveImportIntervalBaselines` are deliberately preserved across
 * transactions, and `availability` is untouched. Safe to call on a `null` /
 * `undefined` connector (no-op).
 * @param connectorStatus - Target connector status to reset in place, or `null` / `undefined` for a no-op.
 */
export const resetConnectorStatus = (connectorStatus: ConnectorStatus | undefined): void => {
  if (connectorStatus == null) {
    return
  }
  if (isNotEmptyArray(connectorStatus.chargingProfiles)) {
    connectorStatus.chargingProfiles = connectorStatus.chargingProfiles.filter(
      chargingProfile =>
        (chargingProfile.chargingProfilePurpose === ChargingProfilePurposeType.TX_PROFILE &&
          chargingProfile.transactionId != null &&
          connectorStatus.transactionId != null &&
          chargingProfile.transactionId !== connectorStatus.transactionId) ||
        chargingProfile.chargingProfilePurpose !== ChargingProfilePurposeType.TX_PROFILE
    )
  }
  resetAuthorizeConnectorStatus(connectorStatus)
  connectorStatus.transactionPending = false
  connectorStatus.transactionRemoteStarted = false
  connectorStatus.transactionStarted = false
  delete connectorStatus.transactionEnding
  delete connectorStatus.transactionStarting
  delete connectorStatus.transactionRestored
  delete connectorStatus.transactionStart
  delete connectorStatus.transactionId
  delete connectorStatus.transactionIdTag
  delete connectorStatus.transactionGroupIdToken
  delete connectorStatus.remoteStartId
  delete connectorStatus.transactionEnergyActiveImportIntervalBaselines
  delete connectorStatus.transactionEnergyActiveImportIntervalCarry
  delete connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt
  connectorStatus.transactionEnergyActiveImportRegisterValue = 0
  delete connectorStatus.transactionBeginMeterValue
  delete connectorStatus.transactionEndedMeterValues
  if (connectorStatus.transactionEndedMeterValuesSetInterval != null) {
    clearInterval(connectorStatus.transactionEndedMeterValuesSetInterval)
    delete connectorStatus.transactionEndedMeterValuesSetInterval
  }
  delete connectorStatus.transactionSeqNo
  delete connectorStatus.transactionStartedExhaustedTransactionId
  delete connectorStatus.publicKeySentInTransaction
  delete connectorStatus.transactionEvseSent
  delete connectorStatus.transactionIdTokenSent
  delete connectorStatus.transactionDeauthorized
  delete connectorStatus.transactionDeauthorizedEnergyWh
}

const STATION_INTERVAL_BASELINE_PREFIX = 'station:'

const sanitizeEnergyIntervalBaselines = (value: unknown): Record<string, number> =>
  isJsonObject(value)
    ? Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, number] =>
          isNotEmptyString(entry[0]) &&
            typeof entry[1] === 'number' &&
            Number.isFinite(entry[1]) &&
            entry[1] >= 0
      )
    )
    : {}

const convertPersistedDate = (value: unknown): Date | undefined => {
  if (!(value instanceof Date) && typeof value !== 'string' && typeof value !== 'number') {
    return undefined
  }
  try {
    return convertToDate(value)
  } catch {
    return undefined
  }
}

const isValidTransactionSeqNo = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const getPersistedCandidateRawPublicKey = (candidate: unknown): string | undefined => {
  if (!isJsonObject(candidate) || !isJsonObject(candidate.request)) return undefined
  const meterValues: unknown = candidate.request.meterValue
  if (!Array.isArray(meterValues)) return undefined
  for (const meterValue of meterValues) {
    if (!isJsonObject(meterValue) || !Array.isArray(meterValue.sampledValue)) continue
    for (const sampledValue of meterValue.sampledValue) {
      if (!isJsonObject(sampledValue) || !isJsonObject(sampledValue.signedMeterValue)) continue
      const publicKey = sampledValue.signedMeterValue.publicKey
      if (isNotEmptyString(publicKey)) return publicKey
    }
  }
  return undefined
}

const getPersistedCandidateTransactionId = (candidate: unknown): string | undefined =>
  isJsonObject(candidate) &&
  isJsonObject(candidate.request) &&
  isJsonObject(candidate.request.transactionInfo) &&
  typeof candidate.request.transactionInfo.transactionId === 'string'
    ? candidate.request.transactionInfo.transactionId
    : undefined

export type PersistedTransactionEventRequestValidator = (
  request: OCPP20TransactionEventRequest
) => boolean

interface PersistedTransactionQueuePreparationContext {
  readonly inletToOutputEfficiency: number
  readonly invalidOwnerCohorts: Set<string>
  readonly legacyOwnerCohorts: Set<string>
  readonly numberOfPhases: number
  readonly ownerConnectorId: number
  readonly ownerEvseId: number
  readonly transactionId: string | undefined
  readonly validateRequest: PersistedTransactionEventRequestValidator
}

const hasValidQueuedEventStructure = (candidate: unknown): boolean =>
  isJsonObject(candidate) &&
  isJsonObject(candidate.request) &&
  isJsonObject(candidate.request.transactionInfo) &&
  isValidTransactionSeqNo(candidate.seqNo) &&
  isValidTransactionSeqNo(candidate.request.seqNo) &&
  typeof candidate.request.eventType === 'string' &&
  typeof candidate.request.triggerReason === 'string' &&
  typeof candidate.request.transactionInfo.transactionId === 'string' &&
  candidate.seqNo === candidate.request.seqNo

const resolveQueuedEventOwner = (
  candidate: unknown,
  ownerEvseId: number,
  ownerConnectorId: number,
  allowLegacyOwnerMigration: boolean
): boolean => {
  if (!isJsonObject(candidate)) return false
  const hasOwnerEvseId = Object.hasOwn(candidate, 'ownerEvseId')
  const hasOwnerConnectorId = Object.hasOwn(candidate, 'ownerConnectorId')
  if (!hasOwnerEvseId && !hasOwnerConnectorId) {
    if (!allowLegacyOwnerMigration) return false
    candidate.ownerEvseId = ownerEvseId
    candidate.ownerConnectorId = ownerConnectorId
    return true
  }
  return (
    hasOwnerEvseId &&
    hasOwnerConnectorId &&
    candidate.ownerEvseId === ownerEvseId &&
    candidate.ownerConnectorId === ownerConnectorId
  )
}

const hasValidQueuedEventEvse = (
  candidate: unknown,
  ownerEvseId: number,
  ownerConnectorId: number
): boolean => {
  if (!isJsonObject(candidate) || !isJsonObject(candidate.request)) return false
  const evse: unknown = candidate.request.evse
  if (!isJsonObject(evse)) return true
  return !(
    evse.id !== ownerEvseId ||
    (evse.connectorId != null && evse.connectorId !== ownerConnectorId)
  )
}

const isValidQueuedEventDeliveryAttempted = (candidate: unknown): boolean =>
  isJsonObject(candidate) &&
  (candidate.deliveryAttempted == null || typeof candidate.deliveryAttempted === 'boolean')

const sanitizeEnergyIntervalRecord = (
  value: unknown,
  isValueValid: (value: number) => boolean
): Record<string, number> | undefined => {
  if (!isJsonObject(value)) return undefined
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]) && isValueValid(entry[1])
    )
  )
}

const sanitizeQueuedEventEnergyFields = (queuedEvent: QueuedTransactionEvent): void => {
  if (queuedEvent.transactionEnergyActiveImportIntervalBaselines != null) {
    const baselines = sanitizeEnergyIntervalRecord(
      queuedEvent.transactionEnergyActiveImportIntervalBaselines,
      value => value >= 0
    )
    if (baselines == null) {
      delete queuedEvent.transactionEnergyActiveImportIntervalBaselines
    } else {
      queuedEvent.transactionEnergyActiveImportIntervalBaselines = baselines
    }
  }
  if (queuedEvent.transactionEnergyActiveImportIntervalConsumption != null) {
    const consumption = sanitizeEnergyIntervalRecord(
      queuedEvent.transactionEnergyActiveImportIntervalConsumption,
      value => value > 0
    )
    if (consumption == null) {
      delete queuedEvent.transactionEnergyActiveImportIntervalConsumption
    } else {
      queuedEvent.transactionEnergyActiveImportIntervalConsumption = consumption
    }
  }
  if (
    queuedEvent.transactionEnergyActiveImportRegisterValue != null &&
    (typeof queuedEvent.transactionEnergyActiveImportRegisterValue !== 'number' ||
      !Number.isFinite(queuedEvent.transactionEnergyActiveImportRegisterValue) ||
      queuedEvent.transactionEnergyActiveImportRegisterValue < 0)
  ) {
    delete queuedEvent.transactionEnergyActiveImportRegisterValue
  }
}

const sanitizeQueuedEventMeterValues = (queuedEvent: QueuedTransactionEvent): boolean => {
  if (queuedEvent.request.meterValue == null) return true
  if (!isNotEmptyArray(queuedEvent.request.meterValue)) return false
  for (const meterValue of queuedEvent.request.meterValue) {
    if (!isJsonObject(meterValue) || !isNotEmptyArray(meterValue.sampledValue)) return false
    const meterValueTimestamp = convertPersistedDate(meterValue.timestamp)
    if (
      meterValueTimestamp == null ||
      !meterValue.sampledValue.every(sampledValue => isJsonObject(sampledValue))
    ) {
      return false
    }
    meterValue.timestamp = meterValueTimestamp
  }
  return true
}

const prepareQueuedTransactionEvent = (
  candidate: unknown,
  validateRequest: PersistedTransactionEventRequestValidator,
  ownerEvseId: number,
  ownerConnectorId: number,
  allowLegacyOwnerMigration: boolean
): QueuedTransactionEvent | undefined => {
  if (!hasValidQueuedEventStructure(candidate)) return undefined
  if (
    !resolveQueuedEventOwner(candidate, ownerEvseId, ownerConnectorId, allowLegacyOwnerMigration)
  ) {
    return undefined
  }
  if (!hasValidQueuedEventEvse(candidate, ownerEvseId, ownerConnectorId)) return undefined
  if (!isValidQueuedEventDeliveryAttempted(candidate)) return undefined
  const queuedEvent = candidate as QueuedTransactionEvent
  if (!validateRequest(queuedEvent.request)) return undefined
  queuedEvent.deliveryAttempted ??= false
  sanitizeQueuedEventEnergyFields(queuedEvent)
  const queuedTimestamp = convertPersistedDate(queuedEvent.timestamp)
  const requestTimestamp = convertPersistedDate(queuedEvent.request.timestamp)
  if (queuedTimestamp == null || requestTimestamp == null) return undefined
  queuedEvent.timestamp = queuedTimestamp
  queuedEvent.request.timestamp = requestTimestamp
  if (!sanitizeQueuedEventMeterValues(queuedEvent)) return undefined
  return queuedEvent
}

const sanitizeTransactionEnergyFields = (connectorStatus: ConnectorStatus): void => {
  const restoredTransactionEnergy = connectorStatus.transactionEnergyActiveImportRegisterValue
  if (
    restoredTransactionEnergy != null &&
    (typeof restoredTransactionEnergy !== 'number' ||
      !Number.isFinite(restoredTransactionEnergy) ||
      restoredTransactionEnergy < 0)
  ) {
    connectorStatus.transactionEnergyActiveImportRegisterValue = 0
  }
  const intervalBaselines = sanitizeEnergyIntervalBaselines(
    connectorStatus.transactionEnergyActiveImportIntervalBaselines
  )
  const physicalIntervalBaselines = {
    ...Object.fromEntries(
      Object.entries(intervalBaselines).filter(
        ([key]) =>
          key.startsWith(STATION_INTERVAL_BASELINE_PREFIX) &&
          key.length > STATION_INTERVAL_BASELINE_PREFIX.length
      )
    ),
    ...sanitizeEnergyIntervalBaselines(connectorStatus.energyActiveImportIntervalBaselines),
  }
  if (!isEmpty(physicalIntervalBaselines)) {
    connectorStatus.energyActiveImportIntervalBaselines = physicalIntervalBaselines
  } else {
    delete connectorStatus.energyActiveImportIntervalBaselines
  }
  const transactionIntervalBaselines = Object.fromEntries(
    Object.entries(intervalBaselines).filter(
      ([key]) => !key.startsWith(STATION_INTERVAL_BASELINE_PREFIX)
    )
  )
  if (!isEmpty(transactionIntervalBaselines)) {
    connectorStatus.transactionEnergyActiveImportIntervalBaselines = transactionIntervalBaselines
  } else {
    delete connectorStatus.transactionEnergyActiveImportIntervalBaselines
  }
  const intervalCarry = connectorStatus.transactionEnergyActiveImportIntervalCarry
  if (intervalCarry != null) {
    if (!isJsonObject(intervalCarry)) {
      delete connectorStatus.transactionEnergyActiveImportIntervalCarry
    } else {
      connectorStatus.transactionEnergyActiveImportIntervalCarry = Object.fromEntries(
        Object.entries(intervalCarry).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0
        )
      )
    }
  }
  const transactionEnergyLastUpdatedAt = convertPersistedDate(
    connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt
  )
  if (transactionEnergyLastUpdatedAt != null) {
    connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt =
      transactionEnergyLastUpdatedAt
  } else {
    delete connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt
  }
}

const sanitizeChargingProfiles = (connectorStatus: ConnectorStatus): void => {
  if (isNotEmptyArray(connectorStatus.chargingProfiles)) {
    connectorStatus.chargingProfiles = connectorStatus.chargingProfiles
      .filter(
        chargingProfile =>
          chargingProfile.chargingProfilePurpose !== ChargingProfilePurposeType.TX_PROFILE
      )
      .map(chargingProfile => {
        const chargingSchedule = getSingleChargingSchedule(chargingProfile)
        if (chargingSchedule != null) {
          chargingSchedule.startSchedule =
            convertToDate(chargingSchedule.startSchedule) ?? new Date()
        }
        chargingProfile.validFrom = convertToDate(chargingProfile.validFrom)
        chargingProfile.validTo = convertToDate(chargingProfile.validTo)
        return chargingProfile
      })
  }
}

/**
 * Rehydrates and sanitizes persisted connector state, migrates legacy
 * station interval baselines, reconstructs queued event dates and active
 * transaction ownership, and returns the same reference for chaining.
 * @param connectorStatus - Target connector status to rehydrate in place.
 * @param numberOfPhases - Physical phase count used to normalize legacy interval samples.
 * @param inletToOutputEfficiency - DC inlet-to-output efficiency used for legacy interval samples.
 * @param restorePersistedTransaction - Whether an active transaction is being cold-restored.
 * @returns The same `connectorStatus` reference, after rehydration.
 */
export const prepareConnectorStatus = (
  connectorStatus: ConnectorStatus,
  numberOfPhases = 3,
  inletToOutputEfficiency = 1,
  restorePersistedTransaction = true
): ConnectorStatus => {
  delete connectorStatus.transactionStarting
  delete connectorStatus.transactionEnding
  if (
    typeof connectorStatus.transactionStartedExhaustedTransactionId !== 'string' ||
    isEmpty(connectorStatus.transactionStartedExhaustedTransactionId) ||
    connectorStatus.transactionStartedExhaustedTransactionId.length > 36
  ) {
    delete connectorStatus.transactionStartedExhaustedTransactionId
  }
  if (connectorStatus.reservation != null) {
    const reservationExpiryDate = convertToDate(connectorStatus.reservation.expiryDate)
    if (reservationExpiryDate != null) {
      connectorStatus.reservation.expiryDate = reservationExpiryDate
    } else {
      delete connectorStatus.reservation
    }
  }
  const transactionStart = convertPersistedDate(connectorStatus.transactionStart)
  if (transactionStart != null) {
    connectorStatus.transactionStart = transactionStart
  } else {
    delete connectorStatus.transactionStart
  }
  sanitizeTransactionEnergyFields(connectorStatus)
  if (!isValidTransactionSeqNo(connectorStatus.transactionSeqNo)) {
    delete connectorStatus.transactionSeqNo
  }
  if (
    connectorStatus.transactionEventQueue != null &&
    !Array.isArray(connectorStatus.transactionEventQueue)
  ) {
    delete connectorStatus.transactionEventQueue
    connectorStatus.publicKeySentInTransaction = false
  }
  connectorStatus.transactionRestored =
    restorePersistedTransaction &&
    connectorStatus.transactionId != null &&
    connectorStatus.transactionStarted === true
  sanitizeChargingProfiles(connectorStatus)
  return connectorStatus
}

/**
 * Normalizes a persisted status list into `[index, status]` entries,
 * accepting either a plain array or an index-prefixed tuple array. A
 * missing list yields no entries.
 * @param statuses - Persisted connector or EVSE status list to normalize.
 * @returns The status list as `[index, status]` entries.
 */
export const toIndexedStatusEntries = <T>(
  statuses: [number, T][] | null | T[] | undefined
): [number, T][] => {
  if (statuses == null) {
    return []
  }
  return isNotEmptyArray(statuses) && Array.isArray(statuses[0])
    ? (statuses as [number, T][])
    : (statuses as T[]).map((status, index): [number, T] => [index, status])
}

const classifyPersistedQueueCandidate = (
  candidate: unknown,
  ownerEvseId: number,
  ownerConnectorId: number,
  validateRequest: PersistedTransactionEventRequestValidator,
  ownerCohorts: {
    invalidOwnerCohorts: Set<string>
    legacyOwnerAttestations: Set<string>
    legacyOwnerCohorts: Set<string>
  }
): void => {
  if (
    !isJsonObject(candidate) ||
    !isJsonObject(candidate.request) ||
    !isJsonObject(candidate.request.transactionInfo) ||
    typeof candidate.request.transactionInfo.transactionId !== 'string'
  ) {
    return
  }
  const candidateTransactionId = candidate.request.transactionInfo.transactionId
  const hasOwnerEvseId = Object.hasOwn(candidate, 'ownerEvseId')
  const hasOwnerConnectorId = Object.hasOwn(candidate, 'ownerConnectorId')
  if (!hasOwnerEvseId && !hasOwnerConnectorId) {
    ownerCohorts.legacyOwnerCohorts.add(candidateTransactionId)
  } else if (
    !hasOwnerEvseId ||
    !hasOwnerConnectorId ||
    candidate.ownerEvseId !== ownerEvseId ||
    candidate.ownerConnectorId !== ownerConnectorId
  ) {
    ownerCohorts.invalidOwnerCohorts.add(candidateTransactionId)
  }
  const requestEvse = candidate.request.evse
  if (
    isJsonObject(requestEvse) &&
    (requestEvse.id !== ownerEvseId ||
      (requestEvse.connectorId != null && requestEvse.connectorId !== ownerConnectorId))
  ) {
    ownerCohorts.invalidOwnerCohorts.add(candidateTransactionId)
  }
  if (
    candidate.request.eventType === OCPP20TransactionEventEnumType.Started &&
    validateRequest(candidate.request as unknown as OCPP20TransactionEventRequest) &&
    isJsonObject(requestEvse) &&
    requestEvse.id === ownerEvseId &&
    (requestEvse.connectorId == null || requestEvse.connectorId === ownerConnectorId)
  ) {
    ownerCohorts.legacyOwnerAttestations.add(candidateTransactionId)
  }
}

const classifyPersistedQueueOwners = (
  persistedQueue: unknown[],
  validateRequest: PersistedTransactionEventRequestValidator,
  ownerEvseId: number,
  ownerConnectorId: number
): { invalidOwnerCohorts: Set<string>; legacyOwnerCohorts: Set<string> } => {
  const ownerCohorts = {
    invalidOwnerCohorts: new Set<string>(),
    legacyOwnerAttestations: new Set<string>(),
    legacyOwnerCohorts: new Set<string>(),
  }
  for (const candidate of persistedQueue) {
    classifyPersistedQueueCandidate(
      candidate,
      ownerEvseId,
      ownerConnectorId,
      validateRequest,
      ownerCohorts
    )
  }
  for (const legacyTransactionId of ownerCohorts.legacyOwnerCohorts) {
    if (!ownerCohorts.legacyOwnerAttestations.has(legacyTransactionId)) {
      ownerCohorts.invalidOwnerCohorts.add(legacyTransactionId)
    }
  }
  return {
    invalidOwnerCohorts: ownerCohorts.invalidOwnerCohorts,
    legacyOwnerCohorts: ownerCohorts.legacyOwnerCohorts,
  }
}

const applyUpdatedEventIntervalConsumption = (
  queuedEvent: QueuedTransactionEvent,
  transactionId: string | undefined,
  numberOfPhases: number,
  inletToOutputEfficiency: number
): void => {
  if (
    queuedEvent.request.eventType !== OCPP20TransactionEventEnumType.Updated ||
    queuedEvent.transactionEnergyActiveImportIntervalConsumption != null ||
    queuedEvent.request.transactionInfo.transactionId !== transactionId ||
    queuedEvent.request.meterValue == null
  ) {
    return
  }
  const intervalConsumption: Record<string, number> = {}
  for (const sampleClock of [true, false]) {
    const baselineKey = buildConfigKey(
      sampleClock ? OCPP20ComponentName.AlignedDataCtrlr : OCPP20ComponentName.SampledDataCtrlr,
      sampleClock
        ? OCPP20RequiredVariableName.Measurands
        : OCPP20RequiredVariableName.TxUpdatedMeasurands
    )
    for (const meterValue of queuedEvent.request.meterValue) {
      const cadenceMeterValue = {
        ...meterValue,
        sampledValue: meterValue.sampledValue.filter(
          sampledValue =>
            (sampledValue.context === OCPP20ReadingContextEnumType.SAMPLE_CLOCK) === sampleClock
        ),
      }
      if (isEmpty(cadenceMeterValue.sampledValue)) continue
      const representedEnergyWh = getRepresentedTransactionIntervalEnergyWh(
        cadenceMeterValue,
        numberOfPhases,
        inletToOutputEfficiency
      )
      if (representedEnergyWh > 0) {
        intervalConsumption[baselineKey] =
          (intervalConsumption[baselineKey] ?? 0) + representedEnergyWh
      }
    }
  }
  if (!isEmpty(intervalConsumption)) {
    queuedEvent.transactionEnergyActiveImportIntervalConsumption = intervalConsumption
  }
}

const isRemovedActiveCarrierCandidate = (
  candidate: unknown,
  candidateTransactionId: string | undefined,
  candidatePublicKey: string | undefined,
  transactionId: string | undefined,
  invalidOwnerCohorts: Set<string>
): boolean =>
  transactionId != null &&
  candidateTransactionId === transactionId &&
  (!isJsonObject(candidate) || candidate.deliveryAttempted !== true) &&
  (candidatePublicKey != null || invalidOwnerCohorts.has(candidateTransactionId))

const resolveDuplicatePreparedEvent = (
  preparedQueue: QueuedTransactionEvent[],
  preparedEventIndexes: Map<string, number>,
  queuedEvent: QueuedTransactionEvent,
  transactionId: string | undefined,
  duplicatePublicKeys: Map<string, string>
):
  | undefined
  | {
    carrierRemoved: boolean
    replaceExisting: boolean
    replacementIndex: number
  } => {
  const queuedTransactionId = queuedEvent.request.transactionInfo.transactionId
  const eventKey = `${queuedTransactionId}\u0000${queuedEvent.seqNo.toString()}`
  const existingIndex = preparedEventIndexes.get(eventKey)
  if (existingIndex == null) {
    preparedEventIndexes.set(eventKey, preparedQueue.length)
    return undefined
  }
  const existingEvent = preparedQueue[existingIndex]
  const replaceExisting =
    queuedEvent.deliveryAttempted === true && existingEvent.deliveryAttempted !== true
  const discardedEvent = replaceExisting ? existingEvent : queuedEvent
  const discardedPublicKey = discardedEvent.request.meterValue
    ?.flatMap(meterValue => meterValue.sampledValue)
    .map(getRawSignedMeterValuePublicKey)
    .find(publicKey => isNotEmptyString(publicKey))
  const carrierRemoved =
    queuedTransactionId === transactionId &&
    discardedEvent.deliveryAttempted !== true &&
    discardedPublicKey != null
  const retainedEvent = replaceExisting ? queuedEvent : existingEvent
  if (
    retainedEvent.deliveryAttempted !== true &&
    discardedEvent.deliveryAttempted !== true &&
    discardedPublicKey != null &&
    !duplicatePublicKeys.has(queuedTransactionId)
  ) {
    duplicatePublicKeys.set(queuedTransactionId, discardedPublicKey)
  }
  return { carrierRemoved, replaceExisting, replacementIndex: existingIndex }
}

const buildPreparedTransactionQueue = (
  persistedQueue: unknown[],
  params: PersistedTransactionQueuePreparationContext
): {
  duplicatePublicKeys: Map<string, string>
  preparedQueue: QueuedTransactionEvent[]
  removedActivePublicKeyCarrier: boolean
} => {
  const {
    inletToOutputEfficiency,
    invalidOwnerCohorts,
    legacyOwnerCohorts,
    numberOfPhases,
    ownerConnectorId,
    ownerEvseId,
    transactionId,
    validateRequest,
  } = params
  let removedActivePublicKeyCarrier = false
  const preparedQueue: QueuedTransactionEvent[] = []
  const preparedEventIndexes = new Map<string, number>()
  const duplicatePublicKeys = new Map<string, string>()
  for (const candidate of persistedQueue) {
    const candidateTransactionId = getPersistedCandidateTransactionId(candidate)
    const candidatePublicKey = getPersistedCandidateRawPublicKey(candidate)
    const queuedEvent =
      candidateTransactionId == null || invalidOwnerCohorts.has(candidateTransactionId)
        ? undefined
        : prepareQueuedTransactionEvent(
          candidate,
          validateRequest,
          ownerEvseId,
          ownerConnectorId,
          legacyOwnerCohorts.has(candidateTransactionId)
        )
    if (queuedEvent == null) {
      if (
        isRemovedActiveCarrierCandidate(
          candidate,
          candidateTransactionId,
          candidatePublicKey,
          transactionId,
          invalidOwnerCohorts
        )
      ) {
        removedActivePublicKeyCarrier = true
      }
      continue
    }
    const duplicateReplacement = resolveDuplicatePreparedEvent(
      preparedQueue,
      preparedEventIndexes,
      queuedEvent,
      transactionId,
      duplicatePublicKeys
    )
    if (duplicateReplacement == null) {
      applyUpdatedEventIntervalConsumption(
        queuedEvent,
        transactionId,
        numberOfPhases,
        inletToOutputEfficiency
      )
      preparedQueue.push(queuedEvent)
      continue
    }
    if (duplicateReplacement.carrierRemoved) {
      removedActivePublicKeyCarrier = true
    }
    if (!duplicateReplacement.replaceExisting) continue
    applyUpdatedEventIntervalConsumption(
      queuedEvent,
      transactionId,
      numberOfPhases,
      inletToOutputEfficiency
    )
    preparedQueue[duplicateReplacement.replacementIndex] = queuedEvent
  }
  return { duplicatePublicKeys, preparedQueue, removedActivePublicKeyCarrier }
}

const trackSampledValuePublicKey = (
  sampledValue: OCPP20SampledValue,
  queuedTransactionId: string,
  queuedEvent: QueuedTransactionEvent,
  transactionsWithPublicKeys: Set<string>,
  publicKeyReplacements: Map<string, ReturnType<typeof getMutableSignedMeterValue>>
): void => {
  const signedMeterValue = getMutableSignedMeterValue(sampledValue)
  if (signedMeterValue == null) return
  if (isNotEmptyString(signedMeterValue.publicKey)) {
    transactionsWithPublicKeys.add(queuedTransactionId)
  } else if (
    queuedEvent.deliveryAttempted !== true &&
    !publicKeyReplacements.has(queuedTransactionId)
  ) {
    publicKeyReplacements.set(queuedTransactionId, signedMeterValue)
  }
}

const collectTransactionPublicKeys = (
  preparedQueue: QueuedTransactionEvent[]
): {
  publicKeyReplacements: Map<string, ReturnType<typeof getMutableSignedMeterValue>>
  transactionsWithPublicKeys: Set<string>
} => {
  const transactionsWithPublicKeys = new Set<string>()
  const publicKeyReplacements = new Map<string, ReturnType<typeof getMutableSignedMeterValue>>()
  for (const queuedEvent of preparedQueue) {
    const queuedTransactionId = queuedEvent.request.transactionInfo.transactionId
    for (const meterValue of queuedEvent.request.meterValue ?? []) {
      for (const sampledValue of meterValue.sampledValue) {
        trackSampledValuePublicKey(
          sampledValue,
          queuedTransactionId,
          queuedEvent,
          transactionsWithPublicKeys,
          publicKeyReplacements
        )
      }
    }
  }
  return { publicKeyReplacements, transactionsWithPublicKeys }
}

const applyPersistedQueuePublicKeyReplacements = (
  preparedQueue: QueuedTransactionEvent[],
  duplicatePublicKeys: Map<string, string>,
  transactionId: string | undefined
): boolean => {
  const { publicKeyReplacements, transactionsWithPublicKeys } =
    collectTransactionPublicKeys(preparedQueue)
  let removedActivePublicKeyCarrier = false
  for (const [duplicateTransactionId, publicKey] of duplicatePublicKeys) {
    if (transactionsWithPublicKeys.has(duplicateTransactionId)) continue
    const replacement = publicKeyReplacements.get(duplicateTransactionId)
    if (replacement != null) {
      replacement.publicKey = publicKey
      transactionsWithPublicKeys.add(duplicateTransactionId)
    } else if (duplicateTransactionId === transactionId) {
      removedActivePublicKeyCarrier = true
    }
  }
  return removedActivePublicKeyCarrier
}

const finalizePersistedTransactionEventQueue = (
  connectorStatus: ConnectorStatus,
  validateRequest: PersistedTransactionEventRequestValidator,
  ownerEvseId: number,
  ownerConnectorId: number,
  numberOfPhases: number,
  inletToOutputEfficiency: number
): void => {
  const transactionId = connectorStatus.transactionId?.toString()
  const persistedQueue = connectorStatus.transactionEventQueue as unknown[]
  const { invalidOwnerCohorts, legacyOwnerCohorts } = classifyPersistedQueueOwners(
    persistedQueue,
    validateRequest,
    ownerEvseId,
    ownerConnectorId
  )
  const {
    duplicatePublicKeys,
    preparedQueue,
    removedActivePublicKeyCarrier: discardedCarrierRemoved,
  } = buildPreparedTransactionQueue(persistedQueue, {
    inletToOutputEfficiency,
    invalidOwnerCohorts,
    legacyOwnerCohorts,
    numberOfPhases,
    ownerConnectorId,
    ownerEvseId,
    transactionId,
    validateRequest,
  })
  let removedActivePublicKeyCarrier = discardedCarrierRemoved
  if (applyPersistedQueuePublicKeyReplacements(preparedQueue, duplicatePublicKeys, transactionId)) {
    removedActivePublicKeyCarrier = true
  }
  const activeTransactionMaxSeqNo =
    transactionId != null
      ? preparedQueue.reduce(
        (maximumSeqNo, queuedEvent) =>
          queuedEvent.request.transactionInfo.transactionId === transactionId
            ? Math.max(maximumSeqNo, queuedEvent.seqNo)
            : maximumSeqNo,
        connectorStatus.transactionSeqNo ?? -1
      )
      : -1
  connectorStatus.transactionEventQueue = preparedQueue
  const bounded = boundTransactionEventQueue(connectorStatus)

  if (
    transactionId != null &&
    bounded.removedEvents.some(
      queuedEvent =>
        queuedEvent.deliveryAttempted !== true &&
        queuedEvent.request.transactionInfo.transactionId === transactionId &&
        queuedEvent.request.meterValue?.some(meterValue =>
          meterValue.sampledValue.some(sampledValue =>
            isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
          )
        ) === true
    )
  ) {
    removedActivePublicKeyCarrier = true
  }
  if (activeTransactionMaxSeqNo >= 0) {
    connectorStatus.transactionSeqNo = activeTransactionMaxSeqNo
  }
  if (
    removedActivePublicKeyCarrier &&
    connectorStatus.publicKeySentInTransaction === true &&
    transactionId != null &&
    preparedQueue.every(
      queuedEvent =>
        queuedEvent.request.transactionInfo.transactionId !== transactionId ||
        queuedEvent.request.meterValue?.every(meterValue =>
          meterValue.sampledValue.every(
            sampledValue => !isNotEmptyString(getRawSignedMeterValuePublicKey(sampledValue))
          )
        ) !== false
    )
  ) {
    connectorStatus.publicKeySentInTransaction = false
  }
}

const hasQueuedTransactionEventOfType = (
  connectorStatus: ConnectorStatus,
  transactionId: string | undefined,
  eventType: OCPP20TransactionEventEnumType
): boolean =>
  transactionId != null &&
  connectorStatus.transactionEventQueue?.some(
    queuedEvent =>
      queuedEvent.request.eventType === eventType &&
      queuedEvent.request.transactionInfo.transactionId === transactionId
  ) === true

const throwIfMissingTerminalEventForMaxSeqNo = (
  connectorStatus: ConnectorStatus,
  transactionId: string
): void => {
  if (connectorStatus.transactionSeqNo !== Number.MAX_SAFE_INTEGER) return
  const hasTerminalEvent =
    connectorStatus.transactionEventQueue?.some(
      queuedEvent =>
        queuedEvent.request.transactionInfo.transactionId === transactionId &&
        queuedEvent.request.eventType === OCPP20TransactionEventEnumType.Ended
    ) === true
  if (!hasTerminalEvent) {
    throw new BaseError(
      `Persisted active transaction ${transactionId} cannot allocate a safe sequence number after ${Number.MAX_SAFE_INTEGER.toString()}`
    )
  }
}

const finalizePersistedTransactionQueueLifecycle = (connectorStatus: ConnectorStatus): void => {
  let transactionId = connectorStatus.transactionId?.toString()
  if (transactionId != null) {
    throwIfMissingTerminalEventForMaxSeqNo(connectorStatus, transactionId)
  }
  const hasQueuedTransactionEvent =
    transactionId != null &&
    connectorStatus.transactionEventQueue?.some(
      queuedEvent => queuedEvent.request.transactionInfo.transactionId === transactionId
    ) === true
  if (
    transactionId != null &&
    connectorStatus.transactionStarted !== true &&
    connectorStatus.transactionStartedExhaustedTransactionId === transactionId &&
    !hasQueuedTransactionEvent
  ) {
    resetConnectorStatus(connectorStatus)
    transactionId = undefined
  }
  const ownsExhaustedStartedTransaction =
    transactionId != null &&
    connectorStatus.transactionStartedExhaustedTransactionId === transactionId
  if (
    connectorStatus.transactionStartedExhaustedTransactionId != null &&
    !ownsExhaustedStartedTransaction
  ) {
    delete connectorStatus.transactionStartedExhaustedTransactionId
  }
  const ownsQueuedStartedEvent =
    connectorStatus.transactionStarted !== true &&
    hasQueuedTransactionEventOfType(
      connectorStatus,
      transactionId,
      OCPP20TransactionEventEnumType.Started
    )
  const ownsQueuedEndedEvent = hasQueuedTransactionEventOfType(
    connectorStatus,
    transactionId,
    OCPP20TransactionEventEnumType.Ended
  )
  if (ownsQueuedEndedEvent) {
    delete connectorStatus.transactionStarting
    connectorStatus.transactionEnding = true
  } else if (
    connectorStatus.transactionStarted !== true &&
    (ownsQueuedStartedEvent || ownsExhaustedStartedTransaction)
  ) {
    connectorStatus.transactionStarted = false
    connectorStatus.transactionStarting = true
  }
  connectorStatus.transactionRestored =
    transactionId != null &&
    (connectorStatus.transactionStarted === true ||
      ownsQueuedStartedEvent ||
      ownsQueuedEndedEvent ||
      ownsExhaustedStartedTransaction)
}

/**
 * Validates and rehydrates a persisted OCPP 2.0 TransactionEvent queue before
 * deriving sequence, signing, or lifecycle ownership from it.
 * @param connectorStatus - Queue owner to finalize in place.
 * @param validateRequest - Canonical TransactionEvent request validator; absent for non-OCPP 2.0.
 * @param ownerEvseId - Canonical EVSE that owns the persisted queue.
 * @param ownerConnectorId - Canonical connector that owns the persisted queue.
 * @param numberOfPhases - Physical phase count for legacy interval migration.
 * @param inletToOutputEfficiency - DC inlet-to-output efficiency for legacy interval migration.
 * @returns The same connector status after queue finalization.
 */
export const preparePersistedTransactionEventQueue = (
  connectorStatus: ConnectorStatus,
  validateRequest: PersistedTransactionEventRequestValidator | undefined,
  ownerEvseId: number,
  ownerConnectorId: number,
  numberOfPhases = 3,
  inletToOutputEfficiency = 1
): ConnectorStatus => {
  delete connectorStatus.transactionStarting
  delete connectorStatus.transactionEnding
  if (validateRequest == null) {
    delete connectorStatus.transactionEventQueue
    connectorStatus.transactionRestored =
      connectorStatus.transactionId != null && connectorStatus.transactionStarted === true
    return connectorStatus
  }
  if (
    connectorStatus.transactionEventQueue != null &&
    !Array.isArray(connectorStatus.transactionEventQueue)
  ) {
    delete connectorStatus.transactionEventQueue
    connectorStatus.publicKeySentInTransaction = false
  } else if (isNotEmptyArray(connectorStatus.transactionEventQueue)) {
    finalizePersistedTransactionEventQueue(
      connectorStatus,
      validateRequest,
      ownerEvseId,
      ownerConnectorId,
      numberOfPhases,
      inletToOutputEfficiency
    )
  }
  finalizePersistedTransactionQueueLifecycle(connectorStatus)
  return connectorStatus
}

const initializeConnectorStatus = (
  connectorStatus: ConnectorStatus,
  defaultMaximumPower?: number
): void => {
  connectorStatus.availability = AvailabilityType.Operative
  connectorStatus.idTagLocalAuthorized = false
  connectorStatus.idTagAuthorized = false
  connectorStatus.transactionRemoteStarted = false
  connectorStatus.transactionStarted = false
  connectorStatus.energyActiveImportRegisterValue = 0
  connectorStatus.transactionEnergyActiveImportRegisterValue = 0
  connectorStatus.chargingProfiles ??= []
  if (defaultMaximumPower != null) {
    connectorStatus.maximumPower ??= defaultMaximumPower
  }
}
