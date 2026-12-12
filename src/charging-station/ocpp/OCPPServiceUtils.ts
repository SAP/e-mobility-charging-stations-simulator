import _Ajv, { type ErrorObject, type JSONSchemaType, type ValidateFunction } from 'ajv'
import _ajvFormats from 'ajv-formats'
import { isDate } from 'date-fns'
import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'

import {
  buildConfigKey,
  type ChargingStation,
  getConfigurationKey,
  type SessionTransactionId,
} from '../../charging-station/index.js'
import {
  advanceStationEnergyRegister,
  areMeterValueUnitsCompatible,
  buildCoherentMeterValue,
  buildCoherentMeterValueSnapshot,
  buildSampledValueFamilyKey,
  type BuildVersionedSampledValue,
  canonicalizeCustomData,
  type CoherentSession,
  isCoherentModeActive,
  recordTransactionIntervalEmission,
  resolveInletToOutputEfficiency,
  resolveLinePhaseIndex,
  resolveMeterValueUnitDivider,
  resolveMeterValueUnitScale,
  resolveRootSeed,
  truncateTransactionIntervalValue,
} from '../../charging-station/meter-values/index.js'
import { BaseError, OCPPError } from '../../exception/index.js'
import { getAssetFilePath } from '../../resolveAssetsDir.js'
import {
  type BootNotificationRequest,
  type BootReasonEnumType,
  type ChargingStationInfo,
  type ConfigurationKeyType,
  type ConnectorStatus,
  CurrentType,
  type CustomDataType,
  ErrorType,
  FileType,
  IncomingRequestCommand,
  isOCPP16SampledValue,
  isOCPP20SampledValue,
  type JsonType,
  type MeasurandPerPhaseSampledValueTemplates,
  type MeasurandValues,
  MessageTrigger,
  type MeterValue,
  MeterValueContext,
  MeterValueLocation,
  MeterValueMeasurand,
  MeterValuePhase,
  MeterValueUnit,
  type OCPP16MeterValue,
  OCPP16MeterValueFormat,
  type OCPP16MeterValueUnit,
  OCPP20ComponentName,
  OCPP20LocationEnumType,
  OCPP20MeasurandEnumType,
  type OCPP20MeterValue,
  OCPP20OptionalVariableName,
  OCPP20PhaseEnumType,
  OCPP20ReadingContextEnumType,
  type OCPP20RequiredVariableName,
  type OCPP20SampledValue,
  OCPP20UnitEnumType,
  type OCPP20UnitOfMeasure,
  type OCPP20VendorVariableName,
  OCPPVersion,
  RequestCommand,
  type SampledValue,
  type SampledValueTemplate,
  StandardParametersKey,
  VendorParametersKey,
} from '../../types/index.js'
import {
  ACElectricUtils,
  clone,
  Constants,
  convertToBoolean,
  convertToFloat,
  convertToInt,
  DCElectricUtils,
  getEnumStringValue,
  getRandomFloatFluctuatedRounded,
  getRandomFloatRounded,
  handleFileException,
  isEmpty,
  isNotEmptyArray,
  isNotEmptyString,
  isOCPP20x,
  isValidRandomIntBounds,
  JSONStringify,
  logger,
  logPrefix,
  max,
  min,
  roundTo,
} from '../../utils/index.js'
import {
  buildOCPP16BootNotificationRequest,
  buildOCPP16SampledValue,
} from './1.6/OCPP16RequestBuilders.js'
import {
  buildOCPP20BootNotificationRequest,
  buildOCPP20SampledValue,
} from './2.0/OCPP20RequestBuilders.js'
import { OCPPConstants } from './OCPPConstants.js'
import {
  parsePublicKeyWithSignedMeterValue,
  type SampledValueSigningConfig,
  validateSigningPrerequisites,
} from './OCPPSignedMeterValueUtils.js'

const moduleName = 'OCPPServiceUtils'

const LINE_PHASES = [MeterValuePhase.L1, MeterValuePhase.L2, MeterValuePhase.L3] as const
const LINE_TO_LINE_PHASES = [
  MeterValuePhase.L1_L2,
  MeterValuePhase.L2_L3,
  MeterValuePhase.L3_L1,
] as const
const LINE_TO_NEUTRAL_PHASES = [
  MeterValuePhase.L1_N,
  MeterValuePhase.L2_N,
  MeterValuePhase.L3_N,
] as const

const toSnapshotBaselineSample = (sampledValue: SampledValue): OCPP20SampledValue => {
  if (isOCPP20SampledValue(sampledValue)) return sampledValue
  const context = getEnumStringValue(OCPP20ReadingContextEnumType, sampledValue.context)
  const location = getEnumStringValue(OCPP20LocationEnumType, sampledValue.location)
  const measurand = getEnumStringValue(OCPP20MeasurandEnumType, sampledValue.measurand)
  const phase = getEnumStringValue(OCPP20PhaseEnumType, sampledValue.phase)
  const unit = getEnumStringValue(OCPP20UnitEnumType, sampledValue.unit)
  return {
    ...(context != null && { context }),
    ...(location != null && { location }),
    ...(measurand != null && { measurand }),
    ...(phase != null && { phase }),
    ...(unit != null && { unitOfMeasure: { unit } }),
    value: convertToFloat(sampledValue.value),
  }
}

export function assertMeterValueBuilderResult (
  meterValue: MeterValue,
  version: OCPPVersion.VERSION_16
): asserts meterValue is OCPP16MeterValue
export function assertMeterValueBuilderResult (
  meterValue: MeterValue,
  version: OCPPVersion.VERSION_20 | OCPPVersion.VERSION_201
): asserts meterValue is OCPP20MeterValue
/**
 * Validates the protocol representation of an internal MeterValue builder result.
 * Empty sampled-value arrays are valid omission signals inside builders.
 * @param meterValue - Internal builder result to validate.
 * @param version - OCPP version expected by the caller.
 * @throws {BaseError} When a non-empty result contains a sample from another OCPP version.
 */
export function assertMeterValueBuilderResult (meterValue: MeterValue, version: OCPPVersion): void {
  const matchesVersion =
    meterValue.sampledValue.length === 0 ||
    (version === OCPPVersion.VERSION_16
      ? meterValue.sampledValue.every(isOCPP16SampledValue)
      : meterValue.sampledValue.every(isOCPP20SampledValue))
  if (!matchesVersion) {
    throw new BaseError(
      `MeterValue builder returned sampled values that do not match OCPP ${version}`
    )
  }
}

const isOCPP20FlagEnabled = (
  chargingStation: ChargingStation,
  component: OCPP20ComponentName,
  variable: OCPP20OptionalVariableName | OCPP20RequiredVariableName | OCPP20VendorVariableName
): boolean =>
  convertToBoolean(getConfigurationKey(chargingStation, buildConfigKey(component, variable))?.value)

export type Ajv = _Ajv.default
// eslint-disable-next-line @typescript-eslint/no-redeclare
const Ajv = _Ajv.default
const ajvFormats = _ajvFormats.default

export const createAjv = (): Ajv => {
  const ajv = new Ajv({
    keywords: ['javaType'],
    multipleOfPrecision: 2,
  })
  ajvFormats(ajv)
  return ajv
}

interface MultiPhaseMeasurandData {
  perPhaseTemplates: MeasurandPerPhaseSampledValueTemplates
  template: SampledValueTemplate
  values: MeasurandValues
}

interface SingleValueMeasurandData {
  phaseValues?: { template: SampledValueTemplate; value: number }[]
  template: SampledValueTemplate
  value: number
}

export const buildBootNotificationRequest = (
  stationInfo: ChargingStationInfo,
  bootReason?: BootReasonEnumType
): BootNotificationRequest | undefined => {
  switch (stationInfo.ocppVersion) {
    case OCPPVersion.VERSION_16:
      return buildOCPP16BootNotificationRequest(stationInfo)
    case OCPPVersion.VERSION_20:
    case OCPPVersion.VERSION_201:
      return buildOCPP20BootNotificationRequest(stationInfo, bootReason)
    default:
      return undefined
  }
}

/**
 * Converts Ajv validation errors to the corresponding OCPP error type.
 * @param errors - Array of Ajv validation error objects
 * @returns OCPP ErrorType corresponding to the validation failure
 */
export const ajvErrorsToErrorType = (errors: ErrorObject[] | null | undefined): ErrorType => {
  if (isNotEmptyArray(errors)) {
    for (const error of errors) {
      switch (error.keyword) {
        case 'dependencies':
        case 'required':
          return ErrorType.OCCURRENCE_CONSTRAINT_VIOLATION
        case 'format':
        case 'pattern':
          return ErrorType.PROPERTY_CONSTRAINT_VIOLATION
        case 'type':
          return ErrorType.TYPE_CONSTRAINT_VIOLATION
      }
    }
  }
  return ErrorType.FORMAT_VIOLATION
}

/**
 * Validates an OCPP payload against a JSON schema validation function.
 * Shared implementation used by request, response, and incoming request validation.
 * @param chargingStation - The charging station instance
 * @param commandName - OCPP command name to validate against
 * @param payload - JSON payload to validate
 * @param validate - Ajv validation function for the command
 * @param context - Description of the validation context (e.g. 'request', 'response')
 * @param clonePayload - Whether to clone payload and convert dates before validation
 * @param forceValidation - Whether to validate even when strict compliance is disabled
 * @returns `true` when payload validation succeeds; `false` otherwise.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export const validatePayload = <T extends JsonType>(
  chargingStation: ChargingStation,
  commandName: IncomingRequestCommand | RequestCommand,
  payload: T,
  validate: undefined | ValidateFunction<JsonType>,
  context: string,
  clonePayload = false,
  forceValidation = false
): boolean => {
  if (!forceValidation && chargingStation.stationInfo?.ocppStrictCompliance === false) {
    return true
  }
  if (validate == null) {
    logger.warn(
      `${chargingStation.logPrefix()} ${moduleName}.validatePayload: No JSON schema validation function found for command '${commandName}' ${context} PDU validation`
    )
    return false
  }
  let payloadToValidate = payload
  if (clonePayload) {
    payloadToValidate = clone(payload)
    convertDateToISOString(payloadToValidate)
  }
  if (validate(payloadToValidate)) {
    return true
  }
  logger.error(
    `${chargingStation.logPrefix()} ${moduleName}.validatePayload: Command '${commandName}' ${context} PDU is invalid: %j`,
    validate.errors
  )
  throw new OCPPError(
    ajvErrorsToErrorType(validate.errors),
    `${context.charAt(0).toUpperCase()}${context.slice(1)} PDU is invalid`,
    commandName,
    JSONStringify(validate.errors, 2)
  )
}

/**
 * Recursively converts Date values to ISO 8601 strings within a JSON-compatible object.
 * @param object - Object whose Date properties will be converted in-place
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export const convertDateToISOString = <T extends JsonType>(object: T): void => {
  for (const [key, value] of Object.entries(object as Record<string, unknown>)) {
    if (isDate(value)) {
      try {
        ;(object as Record<string, unknown>)[key] = value.toISOString()
      } catch {
        // Ignore date conversion error
      }
    } else if (Array.isArray(value)) {
      convertDateToISOStringInArray(value)
    } else if (typeof value === 'object' && value !== null) {
      convertDateToISOString(value as T)
    }
  }
}

/**
 * Recursively converts Date values to ISO 8601 strings within a JSON array.
 * @param value - Array whose Date entries will be converted in-place
 */
const convertDateToISOStringInArray = (value: unknown[]): void => {
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (isDate(item)) {
      try {
        value[i] = item.toISOString()
      } catch {
        // Ignore date conversion error
      }
    } else if (typeof item === 'object' && item !== null) {
      convertDateToISOString(item as JsonType)
    }
  }
}

const buildSocMeasurandValue = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId?: number,
  measurandsKey?: ConfigurationKeyType,
  connectorLocalFallback = false
): null | SingleValueMeasurandData => {
  const socSampledValueTemplate = getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    MeterValueMeasurand.STATE_OF_CHARGE,
    evseId,
    undefined,
    connectorLocalFallback
  )
  if (socSampledValueTemplate == null) {
    return null
  }

  const socMaximumValue = Constants.SOC_MAXIMUM_PERCENT
  const socMinimumValue = socSampledValueTemplate.minimumValue ?? 0
  let socSampledValueTemplateValue: number
  if (isNotEmptyString(socSampledValueTemplate.value)) {
    socSampledValueTemplateValue = getRandomFloatFluctuatedRounded(
      convertToInt(socSampledValueTemplate.value),
      socSampledValueTemplate.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
    )
  } else if (isValidRandomIntBounds(socMinimumValue, socMaximumValue)) {
    socSampledValueTemplateValue = randomInt(socMinimumValue, socMaximumValue + 1)
  } else {
    logger.warn(
      `${chargingStation.logPrefix()} ${moduleName}.buildSocMeasurandValue: invalid SoC bounds socMinimumValue=${socMinimumValue.toString()}, socMaximumValue=${socMaximumValue.toString()} — skipping SoC measurand`
    )
    return null
  }

  return {
    template: socSampledValueTemplate,
    value: socSampledValueTemplateValue,
  }
}

/**
 * Logs an error for out-of-range measurand values (also for in-range values when `debug` is set).
 * @param chargingStation - Target charging station (for log prefix and connector status).
 * @param options - Validation knobs.
 * @param options.connectorId - Connector identifier for logging.
 * @param options.connectorStatus - Optional connector status to skip the lookup.
 * @param options.debug - Log even when the value is in range.
 * @param options.interval - Optional sampling interval in milliseconds, appended to the log line.
 * @param options.maxValue - Maximum allowed value (inclusive).
 * @param options.measurand - Optional measurand name for the log line.
 * @param options.minValue - Minimum allowed value (inclusive).
 * @param options.phase - Optional measurand phase, appended to the log line.
 * @param options.value - Numeric value to validate.
 */
const validateMeasurandValue = (
  chargingStation: ChargingStation,
  options: {
    connectorId: number
    connectorStatus?: ConnectorStatus
    debug: boolean
    interval?: number
    maxValue: number
    measurand?: MeterValueMeasurand
    minValue: number
    phase?: MeterValuePhase
    value: number
  }
): void => {
  const {
    connectorId,
    connectorStatus,
    debug,
    interval,
    maxValue,
    measurand,
    minValue,
    phase,
    value,
  } = options
  if (value > maxValue || value < minValue || debug) {
    const connStatus = connectorStatus ?? chargingStation.getConnectorStatus(connectorId)
    const phaseStr = phase != null ? `, phase ${phase as string}` : ''
    const intervalStr = interval != null ? `, duration: ${interval.toString()}ms` : ''
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.validateMeasurandValue: MeterValues measurand ${
        measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      }: connector id ${connectorId.toString()}${phaseStr}, transaction id ${connStatus?.transactionId?.toString()}, value: ${minValue.toString()}/${value.toString()}/${maxValue.toString()}${intervalStr}`
    )
  }
}

const buildVoltageMeasurandValue = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId?: number,
  measurandsKey?: ConfigurationKeyType,
  connectorLocalFallback = false
): null | SingleValueMeasurandData => {
  const voltageSampledValueTemplate = getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    MeterValueMeasurand.VOLTAGE,
    evseId,
    undefined,
    connectorLocalFallback
  )
  if (voltageSampledValueTemplate == null) {
    return null
  }

  const voltageSampledValueTemplateValue = isNotEmptyString(voltageSampledValueTemplate.value)
    ? convertToInt(voltageSampledValueTemplate.value)
    : chargingStation.getVoltageOut()
  const fluctuationPercent =
    voltageSampledValueTemplate.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
  const voltageMeasurandValue = getRandomFloatFluctuatedRounded(
    voltageSampledValueTemplateValue,
    fluctuationPercent
  )

  return {
    template: voltageSampledValueTemplate,
    value: voltageMeasurandValue,
  }
}

const addMainVoltageToMeterValue = <TSampledValue extends SampledValue>(
  chargingStation: ChargingStation,
  meterValue: { sampledValue: TSampledValue[] },
  voltageData: { template: SampledValueTemplate; value: number },
  buildVersionedSampledValue: (
    sampledValueTemplate: SampledValueTemplate,
    value: number,
    context?: MeterValueContext,
    phase?: MeterValuePhase
  ) => TSampledValue,
  context?: MeterValueContext
): void => {
  const stationInfo = chargingStation.stationInfo
  if (stationInfo == null) {
    return
  }
  if (
    chargingStation.getNumberOfPhases() !== 3 ||
    (chargingStation.getNumberOfPhases() === 3 && stationInfo.mainVoltageMeterValues === true)
  ) {
    meterValue.sampledValue.push(
      buildVersionedSampledValue(voltageData.template, voltageData.value, context)
    )
  }
}

/**
 * Appends a phase-voltage SampledValue to a MeterValue. An entry is always
 * pushed: it uses the phase-specific template when present (with its
 * measurand value) falling back to `mainVoltageData.template` and a value
 * from `phaseMeasurandValue ?? noTemplateFallback ?? nominalVoltage`.
 * @param chargingStation - Target charging station.
 * @param options - Append knobs.
 * @param options.buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options.connectorId - Connector whose templates drive the append.
 * @param options.connectorLocalFallback - Use the local connector as fallback lookup key.
 * @param options.context - Optional MeterValue reading context.
 * @param options.evseId - Optional EVSE identifier for the template lookup.
 * @param options.mainVoltageData - Fallback template for the append.
 * @param options.mainVoltageData.template - Template used when no phase-specific voltage template exists.
 * @param options.mainVoltageData.value - Value carried by the fallback main-voltage data (not read by this helper).
 * @param options.measurandsKey - Optional per-measurand configuration key.
 * @param options.meterValue - MeterValue being mutated in place.
 * @param options.meterValue.sampledValue - SampledValues array appended in place.
 * @param options.nominalVoltage - Nominal voltage in volts matching `phaseLabel` (phase-to-neutral or phase-to-phase).
 * @param options.noTemplateFallback - Value to use when no phase-specific voltage template exists.
 * @param options.phaseLabel - Phase carried by the appended SampledValue.
 *
 * Mutates `options.meterValue` in place (returns no value).
 */
const addPhaseVoltageToMeterValue = <TSampledValue extends SampledValue>(
  chargingStation: ChargingStation,
  options: {
    buildVersionedSampledValue: (
      sampledValueTemplate: SampledValueTemplate,
      value: number,
      context?: MeterValueContext,
      phase?: MeterValuePhase
    ) => TSampledValue
    connectorId: number
    connectorLocalFallback?: boolean
    context?: MeterValueContext
    evseId?: number
    mainVoltageData: { template: SampledValueTemplate; value: number }
    measurandsKey?: ConfigurationKeyType
    meterValue: { sampledValue: TSampledValue[] }
    nominalVoltage: number
    noTemplateFallback?: number
    phaseLabel: MeterValuePhase
  }
): void => {
  const {
    buildVersionedSampledValue,
    connectorId,
    connectorLocalFallback = false,
    context,
    evseId,
    mainVoltageData,
    measurandsKey,
    meterValue,
    nominalVoltage,
    noTemplateFallback,
    phaseLabel,
  } = options
  const phaseSampledValueTemplate = getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    MeterValueMeasurand.VOLTAGE,
    evseId,
    phaseLabel,
    connectorLocalFallback
  )
  let phaseMeasurandValue: number | undefined
  if (phaseSampledValueTemplate != null) {
    const templateValue = isNotEmptyString(phaseSampledValueTemplate.value)
      ? convertToInt(phaseSampledValueTemplate.value)
      : nominalVoltage
    phaseMeasurandValue = getRandomFloatFluctuatedRounded(
      templateValue,
      phaseSampledValueTemplate.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
    )
  }
  meterValue.sampledValue.push(
    buildVersionedSampledValue(
      phaseSampledValueTemplate ?? mainVoltageData.template,
      phaseMeasurandValue ?? noTemplateFallback ?? nominalVoltage,
      context,
      phaseLabel
    )
  )
}

const buildEnergyMeasurandValue = (
  chargingStation: ChargingStation,
  options: {
    allowPhaseFallback?: boolean
    connectorId: number
    connectorLocalFallback?: boolean
    evseId?: number
    interval: number
    measurandsKey?: ConfigurationKeyType
    snapshotOnly?: boolean
    timeScale?: number
  }
): null | SingleValueMeasurandData => {
  const {
    allowPhaseFallback = true,
    connectorId,
    connectorLocalFallback = false,
    evseId,
    interval,
    measurandsKey,
    snapshotOnly = false,
    timeScale = 1,
  } = options
  const enabledMeasurands = resolveEnabledMeasurands(chargingStation, measurandsKey)
  let energyMeasurand: MeterValueMeasurand | undefined
  if (enabledMeasurands?.has(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) !== false) {
    energyMeasurand = MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
  } else if (enabledMeasurands.has(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL)) {
    energyMeasurand = MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
  }
  if (snapshotOnly && energyMeasurand == null) return null
  const configuredEnergyTemplate = getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    energyMeasurand,
    evseId,
    undefined,
    connectorLocalFallback
  )
  const intervalTemplates =
    allowPhaseFallback && energyMeasurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
      ? resolveEnergyIntervalTemplates(chargingStation, connectorId, evseId, undefined)
      : []
  const energyTemplate = configuredEnergyTemplate ?? intervalTemplates.at(0)
  if (energyTemplate == null) return null
  if (snapshotOnly) return { template: energyTemplate, value: 0 }

  checkMeasurandPowerDivider(chargingStation, energyTemplate.measurand)
  const unitDivider =
    energyTemplate.unit === MeterValueUnit.KILO_WATT_HOUR ? Constants.UNIT_DIVIDER_KILO : 1
  const connectorMaximumAvailablePower = chargingStation.getConnectorMaximumAvailablePower(
    connectorId,
    evseId
  )
  const connectorMaximumEnergyRounded = roundTo(
    (connectorMaximumAvailablePower * interval) / Constants.MS_PER_HOUR,
    2
  )
  const minimumEnergy = energyTemplate.minimumValue ?? 0
  const connectorMinimumEnergyRounded = roundTo(minimumEnergy * unitDivider * timeScale, 2)

  const energyValueRounded = isNotEmptyString(energyTemplate.value)
    ? getRandomFloatFluctuatedRounded(
      getLimitFromSampledValueTemplateCustomValue(
        energyTemplate.value,
        connectorMaximumEnergyRounded,
        connectorMinimumEnergyRounded,
        {
          fallbackValue: minimumEnergy,
          limitationEnabled: chargingStation.stationInfo?.customValueLimitationMeterValues,
          unitMultiplier: unitDivider * timeScale,
        }
      ),
      energyTemplate.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
    )
    : getRandomFloatRounded(connectorMinimumEnergyRounded, connectorMaximumEnergyRounded)

  return {
    template: energyTemplate,
    value: energyValueRounded,
  }
}

const updateConnectorEnergyValues = (
  chargingStation: ChargingStation,
  connectorStatus: ConnectorStatus | undefined,
  energyValue: number,
  evseId?: number,
  transactionEnergyValue = energyValue,
  timestamp?: Date
): void => {
  if (connectorStatus != null) {
    if (
      connectorStatus.energyActiveImportRegisterValue != null &&
      connectorStatus.energyActiveImportRegisterValue >= 0 &&
      connectorStatus.transactionEnergyActiveImportRegisterValue != null &&
      connectorStatus.transactionEnergyActiveImportRegisterValue >= 0
    ) {
      connectorStatus.energyActiveImportRegisterValue += energyValue
      connectorStatus.transactionEnergyActiveImportRegisterValue += transactionEnergyValue
    } else {
      connectorStatus.energyActiveImportRegisterValue = 0
      connectorStatus.transactionEnergyActiveImportRegisterValue = 0
    }
    advanceStationEnergyRegister(
      chargingStation,
      evseId,
      chargingStation.stationInfo?.currentOutType ?? CurrentType.AC,
      MeterValueLocation.OUTLET,
      energyValue
    )
    if (
      evseId != null &&
      timestamp != null &&
      chargingStation.stationInfo?.meteringPerTransaction !== true
    ) {
      const evseStatus = chargingStation.getEvseStatus(evseId)
      if (
        evseStatus != null &&
        (evseStatus.energyActiveImportRegisterLastUpdatedAt == null ||
          timestamp > evseStatus.energyActiveImportRegisterLastUpdatedAt)
      ) {
        evseStatus.energyActiveImportRegisterLastUpdatedAt = timestamp
      }
    }
  }
}

const fluctuateTemplateValue = (
  chargingStation: ChargingStation,
  template: SampledValueTemplate | undefined,
  maximum: number,
  minimum: number,
  resultDivisor = 1
): number | undefined => {
  if (template == null || !isNotEmptyString(template.value)) {
    return undefined
  }
  return getRandomFloatFluctuatedRounded(
    getLimitFromSampledValueTemplateCustomValue(template.value, maximum, minimum, {
      fallbackValue: minimum,
      limitationEnabled: chargingStation.stationInfo?.customValueLimitationMeterValues,
    }) / resultDivisor,
    template.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
  )
}

const buildPerPhaseTemplates = (
  chargingStation: ChargingStation,
  connectorId: number,
  measurandsKey: ConfigurationKeyType | undefined,
  measurand: MeterValueMeasurand,
  evseId: number | undefined,
  phases: [MeterValuePhase, MeterValuePhase, MeterValuePhase],
  connectorLocalFallback: boolean
): MeasurandPerPhaseSampledValueTemplates => ({
  L1: getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    measurand,
    evseId,
    phases[0],
    connectorLocalFallback
  ),
  L2: getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    measurand,
    evseId,
    phases[1],
    connectorLocalFallback
  ),
  L3: getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    measurand,
    evseId,
    phases[2],
    connectorLocalFallback
  ),
})

const buildPowerMeasurandValue = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId?: number,
  measurandsKey?: ConfigurationKeyType,
  idle = false,
  connectorLocalFallback = false
): MultiPhaseMeasurandData | null => {
  const powerTemplate = getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    MeterValueMeasurand.POWER_ACTIVE_IMPORT,
    evseId,
    undefined,
    connectorLocalFallback
  )
  if (powerTemplate == null) {
    return null
  }

  const perPhaseTemplates: MeasurandPerPhaseSampledValueTemplates =
    chargingStation.getNumberOfPhases() === 3
      ? buildPerPhaseTemplates(
        chargingStation,
        connectorId,
        measurandsKey,
        MeterValueMeasurand.POWER_ACTIVE_IMPORT,
        evseId,
        [MeterValuePhase.L1_N, MeterValuePhase.L2_N, MeterValuePhase.L3_N],
        connectorLocalFallback
      )
      : {}

  checkMeasurandPowerDivider(chargingStation, powerTemplate.measurand)
  const powerValues: MeasurandValues = {} as MeasurandValues
  if (idle) {
    return {
      perPhaseTemplates,
      template: powerTemplate,
      values: { allPhases: 0, L1: 0, L2: 0, L3: 0 },
    }
  }
  const unitDivider =
    powerTemplate.unit === MeterValueUnit.KILO_WATT ? Constants.UNIT_DIVIDER_KILO : 1
  const connectorMaximumAvailablePower = chargingStation.getConnectorMaximumAvailablePower(
    connectorId,
    evseId
  )
  const connectorMaximumPower = Math.round(connectorMaximumAvailablePower)
  const connectorMaximumPowerPerPhase = Math.round(
    connectorMaximumAvailablePower / chargingStation.getNumberOfPhases()
  )
  const connectorMinimumPower = Math.round(powerTemplate.minimumValue ?? 0)
  const connectorMinimumPowerPerPhase = Math.round(
    connectorMinimumPower / chargingStation.getNumberOfPhases()
  )

  switch (chargingStation.stationInfo?.currentOutType) {
    case CurrentType.AC:
      if (chargingStation.getNumberOfPhases() === 3) {
        const defaultFluctuatedPowerPerPhase = fluctuateTemplateValue(
          chargingStation,
          powerTemplate,
          connectorMaximumPower / unitDivider,
          connectorMinimumPower / unitDivider,
          chargingStation.getNumberOfPhases()
        )
        const phase1Value = fluctuateTemplateValue(
          chargingStation,
          perPhaseTemplates.L1,
          connectorMaximumPowerPerPhase / unitDivider,
          connectorMinimumPowerPerPhase / unitDivider
        )
        const phase2Value = fluctuateTemplateValue(
          chargingStation,
          perPhaseTemplates.L2,
          connectorMaximumPowerPerPhase / unitDivider,
          connectorMinimumPowerPerPhase / unitDivider
        )
        const phase3Value = fluctuateTemplateValue(
          chargingStation,
          perPhaseTemplates.L3,
          connectorMaximumPowerPerPhase / unitDivider,
          connectorMinimumPowerPerPhase / unitDivider
        )
        powerValues.L1 =
          phase1Value ??
          defaultFluctuatedPowerPerPhase ??
          getRandomFloatRounded(
            connectorMinimumPowerPerPhase / unitDivider,
            connectorMaximumPowerPerPhase / unitDivider
          )
        powerValues.L2 =
          phase2Value ??
          defaultFluctuatedPowerPerPhase ??
          getRandomFloatRounded(
            connectorMinimumPowerPerPhase / unitDivider,
            connectorMaximumPowerPerPhase / unitDivider
          )
        powerValues.L3 =
          phase3Value ??
          defaultFluctuatedPowerPerPhase ??
          getRandomFloatRounded(
            connectorMinimumPowerPerPhase / unitDivider,
            connectorMaximumPowerPerPhase / unitDivider
          )
      } else {
        powerValues.L1 =
          fluctuateTemplateValue(
            chargingStation,
            powerTemplate,
            connectorMaximumPower / unitDivider,
            connectorMinimumPower / unitDivider
          ) ??
          getRandomFloatRounded(
            connectorMinimumPower / unitDivider,
            connectorMaximumPower / unitDivider
          )
        powerValues.L2 = 0
        powerValues.L3 = 0
      }
      powerValues.allPhases = roundTo(powerValues.L1 + powerValues.L2 + powerValues.L3, 2)
      break
    case CurrentType.DC:
      powerValues.allPhases =
        fluctuateTemplateValue(
          chargingStation,
          powerTemplate,
          connectorMaximumPower / unitDivider,
          connectorMinimumPower / unitDivider
        ) ??
        getRandomFloatRounded(
          connectorMinimumPower / unitDivider,
          connectorMaximumPower / unitDivider
        )
      break
    default: {
      const errorMsg = `MeterValues measurand ${
        powerTemplate.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      }: Unknown ${chargingStation.stationInfo?.currentOutType} currentOutType in template file ${
        chargingStation.templateFile
      }, cannot calculate ${
        powerTemplate.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      } measurand value`
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.buildPowerMeasurandValue: ${errorMsg}`
      )
      throw new OCPPError(ErrorType.INTERNAL_ERROR, errorMsg, RequestCommand.METER_VALUES)
    }
  }

  return {
    perPhaseTemplates,
    template: powerTemplate,
    values: powerValues,
  }
}

const buildCurrentMeasurandValue = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId?: number,
  measurandsKey?: ConfigurationKeyType,
  idle = false,
  connectorLocalFallback = false
): MultiPhaseMeasurandData | null => {
  const currentTemplate = getSampledValueTemplate(
    chargingStation,
    connectorId,
    measurandsKey,
    MeterValueMeasurand.CURRENT_IMPORT,
    evseId,
    undefined,
    connectorLocalFallback
  )
  if (currentTemplate == null) {
    return null
  }

  let perPhaseTemplates: MeasurandPerPhaseSampledValueTemplates = {}
  if (chargingStation.getNumberOfPhases() === 3) {
    perPhaseTemplates = {
      L1: getSampledValueTemplate(
        chargingStation,
        connectorId,
        measurandsKey,
        MeterValueMeasurand.CURRENT_IMPORT,
        evseId,
        MeterValuePhase.L1,
        connectorLocalFallback
      ),
      L2: getSampledValueTemplate(
        chargingStation,
        connectorId,
        measurandsKey,
        MeterValueMeasurand.CURRENT_IMPORT,
        evseId,
        MeterValuePhase.L2,
        connectorLocalFallback
      ),
      L3: getSampledValueTemplate(
        chargingStation,
        connectorId,
        measurandsKey,
        MeterValueMeasurand.CURRENT_IMPORT,
        evseId,
        MeterValuePhase.L3,
        connectorLocalFallback
      ),
    }
  }

  checkMeasurandPowerDivider(chargingStation, currentTemplate.measurand)
  const currentValues: MeasurandValues = {} as MeasurandValues
  if (idle) {
    return {
      perPhaseTemplates,
      template: currentTemplate,
      values: { allPhases: 0, L1: 0, L2: 0, L3: 0 },
    }
  }
  const connectorMaximumAvailablePower = chargingStation.getConnectorMaximumAvailablePower(
    connectorId,
    evseId
  )
  const connectorMinimumAmperage = currentTemplate.minimumValue ?? 0
  let connectorMaximumAmperage: number

  switch (chargingStation.stationInfo?.currentOutType) {
    case CurrentType.AC:
      connectorMaximumAmperage = ACElectricUtils.amperagePerPhaseFromPower(
        chargingStation.getNumberOfPhases(),
        connectorMaximumAvailablePower,
        chargingStation.getVoltageOut()
      )
      if (chargingStation.getNumberOfPhases() === 3) {
        const defaultFluctuatedAmperagePerPhase = fluctuateTemplateValue(
          chargingStation,
          currentTemplate,
          connectorMaximumAmperage,
          connectorMinimumAmperage
        )

        const phase1Value = fluctuateTemplateValue(
          chargingStation,
          perPhaseTemplates.L1,
          connectorMaximumAmperage,
          connectorMinimumAmperage
        )

        const phase2Value = fluctuateTemplateValue(
          chargingStation,
          perPhaseTemplates.L2,
          connectorMaximumAmperage,
          connectorMinimumAmperage
        )

        const phase3Value = fluctuateTemplateValue(
          chargingStation,
          perPhaseTemplates.L3,
          connectorMaximumAmperage,
          connectorMinimumAmperage
        )

        currentValues.L1 =
          phase1Value ??
          defaultFluctuatedAmperagePerPhase ??
          getRandomFloatRounded(connectorMinimumAmperage, connectorMaximumAmperage)
        currentValues.L2 =
          phase2Value ??
          defaultFluctuatedAmperagePerPhase ??
          getRandomFloatRounded(connectorMinimumAmperage, connectorMaximumAmperage)
        currentValues.L3 =
          phase3Value ??
          defaultFluctuatedAmperagePerPhase ??
          getRandomFloatRounded(connectorMinimumAmperage, connectorMaximumAmperage)
      } else {
        currentValues.L1 =
          fluctuateTemplateValue(
            chargingStation,
            currentTemplate,
            connectorMaximumAmperage,
            connectorMinimumAmperage
          ) ?? getRandomFloatRounded(connectorMinimumAmperage, connectorMaximumAmperage)
        currentValues.L2 = 0
        currentValues.L3 = 0
      }
      currentValues.allPhases = roundTo(
        (currentValues.L1 + currentValues.L2 + currentValues.L3) /
          chargingStation.getNumberOfPhases(),
        2
      )
      break
    case CurrentType.DC:
      connectorMaximumAmperage = DCElectricUtils.amperage(
        connectorMaximumAvailablePower,
        chargingStation.getVoltageOut()
      )
      currentValues.allPhases =
        fluctuateTemplateValue(
          chargingStation,
          currentTemplate,
          connectorMaximumAmperage,
          connectorMinimumAmperage
        ) ?? getRandomFloatRounded(connectorMinimumAmperage, connectorMaximumAmperage)
      break
    default: {
      const errorMsg = `MeterValues measurand ${
        currentTemplate.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      }: Unknown ${chargingStation.stationInfo?.currentOutType} currentOutType in template file ${
        chargingStation.templateFile
      }, cannot calculate ${
        currentTemplate.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      } measurand value`
      logger.error(
        `${chargingStation.logPrefix()} ${moduleName}.buildCurrentMeasurandValue: ${errorMsg}`
      )
      throw new OCPPError(ErrorType.INTERNAL_ERROR, errorMsg, RequestCommand.METER_VALUES)
    }
  }

  return {
    perPhaseTemplates,
    template: currentTemplate,
    values: currentValues,
  }
}

/**
 * Builds an empty MeterValue with no sampled values.
 * @param timestamp - Meter value timestamp; defaults to the current time
 * @returns Empty MeterValue object
 */
export const buildEmptyMeterValue = (timestamp = new Date()): MeterValue => ({
  sampledValue: [],
  timestamp,
})

/**
 * Resolved meter-value identity shared by {@link buildIdentifiedMeterValue} and
 * {@link createVersionedSampledValueDispatcher}. Either transaction-derived
 * (legacy callers pass only `transactionId`) or provided directly for
 * clock-aligned reporting (`connectorId` + `evseId` + `snapshot` + optional
 * UTC slot `timestamp`, #2011 Category 2F).
 */
interface ResolvedMeterValueIdentity {
  advanceEnergy?: boolean
  commitState?: boolean
  connectorId?: number
  deferEnergyInterval?: boolean
  energyElapsedInterval?: number
  energyIntervalWhOverride?: number
  energyNominalInterval?: number
  energyRegisterWhOverride?: number
  evseId?: number
  idle?: boolean
  /** Projects output-side energy overrides to their configured DC meter location. */
  projectDcForLocation?: boolean
  sampledValueBaseline?: OCPP20SampledValue[]
  sampledValueTemplates?: SampledValueTemplate[]
  snapshot?: boolean
  suppressSigning?: boolean
  timestamp?: Date
  transactionId?: number | string
}

/** Fields resolved by {@link resolveSampledValueFields} from a sampled-value template. */
interface SampledValueFields {
  context: MeterValueContext
  location: MeterValueLocation | undefined
  measurand: MeterValueMeasurand
  phase: MeterValuePhase | undefined
  unit: string | undefined
  value: number
}

/**
 * Internal dispatch bag returned by {@link createVersionedSampledValueDispatcher}
 * and consumed by {@link buildIdentifiedMeterValue}. Not exported: kept out of the
 * module surface so external callers rely on the higher-level entry point.
 */
interface VersionedSampledValueDispatch {
  buildUnsignedVersionedSampledValue: BuildVersionedSampledValue
  buildVersionedSampledValue: BuildVersionedSampledValue
  connectorId: number
  evseId: number | undefined
  signingConfig: SampledValueSigningConfig | undefined
  /**
   * Passed by reference; the closure assigned to `buildVersionedSampledValue`
   * mutates its `publicKeyIncluded` flag when a signed OCPP 2.0.1 SampledValue
   * is emitted. Callers rely on the reference identity to detect the mutation.
   */
  signingState: { publicKeyIncluded: boolean }
}

/**
 * Resolves the OCPP 2.0 sampled-value signing configuration for the given
 * reading context, or `undefined` when signing is disabled.
 * @param chargingStation - Target charging station.
 * @param context - MeterValue reading context.
 * @param signReadingsComponent - Device Model controller whose signing policy applies.
 * @param transactionId - Active transaction identifier, if any.
 * @param connectorId - Resolved connector id.
 * @param evseId - Resolved EVSE id.
 * @returns The signing configuration, or `undefined` when signing is off.
 */
const resolveOCPP20SigningConfig = (
  chargingStation: ChargingStation,
  context: MeterValueContext | undefined,
  signReadingsComponent: OCPP20ComponentName,
  transactionId: SessionTransactionId,
  connectorId: number,
  evseId: number
): SampledValueSigningConfig | undefined => {
  const signReadings = isOCPP20FlagEnabled(
    chargingStation,
    signReadingsComponent,
    StandardParametersKey.SignReadings
  )
  // Standard SignReadings applies to every configured aligned sample,
  // including station/EVSE readings that have no transaction identity.
  if (!signReadings) return undefined
  let signingEnabledForContext = true
  if (
    context === OCPP20ReadingContextEnumType.TRANSACTION_BEGIN &&
    signReadingsComponent === OCPP20ComponentName.SampledDataCtrlr
  ) {
    signingEnabledForContext = isOCPP20FlagEnabled(
      chargingStation,
      OCPP20ComponentName.SampledDataCtrlr,
      VendorParametersKey.SignStartedReadings
    )
  } else if (
    context == null ||
    context === OCPP20ReadingContextEnumType.SAMPLE_PERIODIC ||
    (context === OCPP20ReadingContextEnumType.SAMPLE_CLOCK && transactionId != null)
  ) {
    signingEnabledForContext = isOCPP20FlagEnabled(
      chargingStation,
      signReadingsComponent,
      VendorParametersKey.SignUpdatedReadings
    )
  }
  if (!signingEnabledForContext) return undefined

  const publicKeyWithSignedMeterValueStr = getConfigurationKey(
    chargingStation,
    buildConfigKey(
      OCPP20ComponentName.OCPPCommCtrlr,
      StandardParametersKey.PublicKeyWithSignedMeterValue
    )
  )?.value
  const publicKeyHex = getConfigurationKey(
    chargingStation,
    buildConfigKey(OCPP20ComponentName.FiscalMetering, VendorParametersKey.PublicKey)
  )?.value
  const configuredSigningMethod = getConfigurationKey(
    chargingStation,
    buildConfigKey(OCPP20ComponentName.FiscalMetering, VendorParametersKey.SigningMethod)
  )?.value

  const prerequisiteResult = validateSigningPrerequisites(publicKeyHex, configuredSigningMethod)
  if (!prerequisiteResult.enabled) {
    logger.warn(
      `${chargingStation.logPrefix()} ${moduleName}.resolveOCPP20SigningConfig: Signed meter values disabled: ${prerequisiteResult.reason}`
    )
    return undefined
  }
  return {
    enabled: true,
    meterSerialNumber: chargingStation.stationInfo?.meterSerialNumber ?? 'UNKNOWN',
    publicKeyHex,
    publicKeySentInTransaction:
      chargingStation.getConnectorStatus(connectorId, evseId)?.publicKeySentInTransaction ?? false,
    publicKeyWithSignedMeterValue: parsePublicKeyWithSignedMeterValue(
      publicKeyWithSignedMeterValueStr
    ),
    signingMethod: prerequisiteResult.signingMethod,
    transactionId:
      transactionId ??
      `${chargingStation.stationInfo?.chargingStationId ?? 'UNKNOWN'}:${evseId.toString()}:${connectorId.toString()}`,
  }
}

/**
 * Resolves the connector/EVSE ids and constructs the OCPP-version dispatcher
 * used by {@link buildIdentifiedMeterValue}, the shared builder behind {@link buildMeterValue} and {@link buildClockAlignedConnectorMeterValue}.
 * The identity is either transaction-derived (legacy callers) or provided
 * directly (clock-aligned reporting for idle connectors, #2011 Category 2F).
 * @param chargingStation - Target charging station.
 * @param identity - Meter value source.
 * @param identity.connectorId - Direct connector id (clock path) or resolved
 *   from `transactionId`.
 * @param identity.evseId - Direct EVSE id or resolved from `transactionId`.
 * @param identity.snapshot - Whether this build serializes state without
 *   advancing physical registers or coherent-session state.
 * @param identity.transactionId - Active transaction identifier when building
 *   transactional meter values.
 * @param context - Optional MeterValue reading context.
 * @param signReadingsComponent - Device Model controller whose signing policy applies.
 * @returns The dispatch bundle.
 */
const createVersionedSampledValueDispatcher = (
  chargingStation: ChargingStation,
  identity: ResolvedMeterValueIdentity,
  context: MeterValueContext | undefined,
  signReadingsComponent: OCPP20ComponentName
): VersionedSampledValueDispatch => {
  const { transactionId } = identity
  const connectorId =
    identity.connectorId ?? chargingStation.getConnectorIdByTransactionId(transactionId)
  let evseId: number | undefined
  let buildVersionedSampledValue: BuildVersionedSampledValue
  let buildUnsignedVersionedSampledValue: BuildVersionedSampledValue
  let signingConfig: SampledValueSigningConfig | undefined
  const signingState = { publicKeyIncluded: false }
  switch (chargingStation.stationInfo?.ocppVersion) {
    case OCPPVersion.VERSION_16:
      if (connectorId == null) {
        throw new OCPPError(
          ErrorType.INTERNAL_ERROR,
          `Cannot build MeterValues: no connector found for transaction ${String(transactionId)}`,
          RequestCommand.METER_VALUES
        )
      }
      buildVersionedSampledValue = buildOCPP16SampledValue
      buildUnsignedVersionedSampledValue = buildOCPP16SampledValue
      break
    case OCPPVersion.VERSION_20:
    case OCPPVersion.VERSION_201:
      evseId = identity.evseId ?? chargingStation.getEvseIdByTransactionId(transactionId)
      if (connectorId == null || evseId == null) {
        throw new OCPPError(
          ErrorType.INTERNAL_ERROR,
          `Cannot build MeterValues: no connector/EVSE found for transaction ${String(transactionId)}`,
          RequestCommand.METER_VALUES
        )
      }
      signingConfig = resolveOCPP20SigningConfig(
        chargingStation,
        context,
        signReadingsComponent,
        transactionId,
        connectorId,
        evseId
      )

      buildVersionedSampledValue = (
        sampledValueTemplate: SampledValueTemplate,
        value: number,
        ctx?: MeterValueContext,
        phase?: MeterValuePhase
      ) => {
        const result = buildOCPP20SampledValue(
          sampledValueTemplate,
          value,
          ctx,
          phase,
          signingConfig
        )
        if (result.publicKeyIncluded) {
          signingState.publicKeyIncluded = true
          if (signingConfig != null) signingConfig.publicKeySentInTransaction = true
        }
        return result.sampledValue
      }
      buildUnsignedVersionedSampledValue = (
        sampledValueTemplate: SampledValueTemplate,
        value: number,
        ctx?: MeterValueContext,
        phase?: MeterValuePhase
      ) => buildOCPP20SampledValue(sampledValueTemplate, value, ctx, phase).sampledValue
      break
    default:
      throw new OCPPError(
        ErrorType.INTERNAL_ERROR,
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        `Cannot build meterValue: OCPP version ${chargingStation.stationInfo?.ocppVersion} not supported`,
        RequestCommand.METER_VALUES
      )
  }
  return {
    buildUnsignedVersionedSampledValue,
    buildVersionedSampledValue,
    connectorId,
    evseId,
    signingConfig,
    signingState,
  }
}

// Module-scope keyed by `ChargingStation` instance (auto-collected on GC).
// Kept off the class API to avoid touching `ChargingStation` for a
// warn-once diagnostic; the WeakMap's semantics match the intent — one
// bag of already-warned entries per station, freed with the station.
// Distinct pattern from the class-scoped lifecycle-state WeakMap on
// `OCPPIncomingRequestService.stationsState`: no `stop()` lifecycle, no
// abort semantics, no `resetStationState` hook — a diagnostic side-effect
// cache freed only by GC.
const warnedInvalidMeasurands = new WeakMap<ChargingStation, Set<string>>()
const getOrCreateWarnedMeasurands = (chargingStation: ChargingStation): Set<string> => {
  let warned = warnedInvalidMeasurands.get(chargingStation)
  if (warned == null) {
    warned = new Set<string>()
    warnedInvalidMeasurands.set(chargingStation, warned)
  }
  return warned
}

/**
 * Resolves the set of measurands enabled by the configured OCPP variable.
 *
 * Presence-aware semantics:
 * - No key resolves ⇒ returns `undefined` (no filter — all templates emit,
 *   preserving the default behavior).
 * - Key resolves but the configuration variable is **absent** (never
 *   written) ⇒ returns `{Energy.Active.Import.Register}` (default measurand,
 *   ergonomic parity with a station that never set the variable).
 * - Key resolves and the configuration variable is **present** ⇒ the CSV
 *   is honored verbatim, including an explicit empty value which yields an
 *   empty allow-list (spec-compliant suppression per OCPP 2.0.1 J02.FR.11).
 *
 * Governs OCPP 2.0.1 J02.FR.11 (`TxUpdatedMeasurands`), E02.FR.09
 * (`TxStartedMeasurands`), E06.FR.11 (`TxEndedMeasurands`), and OCPP 1.6
 * `MeterValuesSampledData`.
 * @param chargingStation - Target charging station.
 * @param measurandsKey - Configuration key threaded from the caller. When
 *   `undefined` (or omitted), defaults to `StandardParametersKey.MeterValuesSampledData`
 *   for OCPP 1.6 stations and returns `undefined` (no filter) for all
 *   other versions.
 * @returns Enabled measurand set, or `undefined` for no filter.
 */
const resolveEnabledMeasurands = (
  chargingStation: ChargingStation,
  measurandsKey: ConfigurationKeyType | undefined
): ReadonlySet<MeterValueMeasurand> | undefined => {
  const effectiveKey =
    measurandsKey ??
    (chargingStation.stationInfo?.ocppVersion === OCPPVersion.VERSION_16
      ? StandardParametersKey.MeterValuesSampledData
      : undefined)
  if (effectiveKey == null) {
    return undefined
  }
  const rawValue = getConfigurationKey(chargingStation, effectiveKey)?.value
  if (rawValue == null) {
    return new Set<MeterValueMeasurand>([MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER])
  }
  const enabled = new Set<MeterValueMeasurand>()
  for (const entry of rawValue.split(',')) {
    const trimmed = entry.trim()
    if (isEmpty(trimmed)) {
      continue
    }
    const measurand = getEnumStringValue(MeterValueMeasurand, trimmed)
    if (measurand != null) {
      enabled.add(measurand)
      continue
    }
    const warned = getOrCreateWarnedMeasurands(chargingStation)
    if (!warned.has(trimmed)) {
      warned.add(trimmed)
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.resolveEnabledMeasurands: unknown measurand '${trimmed}' in ${effectiveKey} — ignored`
      )
    }
  }
  return enabled
}

const resolveClockAlignedTemplates = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId: number | undefined
): SampledValueTemplate[] => {
  const evseTemplates =
    evseId != null ? chargingStation.getEvseStatus(evseId)?.MeterValues : undefined
  return isNotEmptyArray(evseTemplates)
    ? evseTemplates
    : (chargingStation.getConnectorStatus(connectorId, evseId)?.MeterValues ?? [])
}

const getEnergyTemplateIdentity = (
  template: SampledValueTemplate,
  ocppVersion: OCPPVersion | undefined,
  context: MeterValueContext | undefined
): string => {
  const resolved = resolveSampledValueFields(template, 0, context, template.phase)
  return JSON.stringify([
    resolved.phase,
    resolved.location,
    ocppVersion === OCPPVersion.VERSION_16
      ? resolved.unit
      : (template.unitOfMeasure?.unit ?? resolved.unit),
    ocppVersion === OCPPVersion.VERSION_16 ? 0 : (template.unitOfMeasure?.multiplier ?? 0),
    resolved.context,
    ocppVersion === OCPPVersion.VERSION_16
      ? (template.format ?? OCPP16MeterValueFormat.RAW)
      : [
          canonicalizeCustomData(template.customData),
          canonicalizeCustomData(template.unitOfMeasure?.customData),
        ],
  ])
}

const addEnergyIntervalTemplateFallbacks = (
  templates: readonly SampledValueTemplate[],
  ocppVersion: OCPPVersion | undefined,
  context: MeterValueContext | undefined
): SampledValueTemplate[] => {
  const explicitIntervalIdentities = new Set(
    templates
      .filter(template => template.measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL)
      .map(template => getEnergyTemplateIdentity(template, ocppVersion, context))
  )
  return templates.flatMap((template): SampledValueTemplate[] => {
    const measurand = template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
    if (
      measurand !== MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER ||
      explicitIntervalIdentities.has(getEnergyTemplateIdentity(template, ocppVersion, context))
    ) {
      return [template]
    }
    return [
      template,
      {
        ...template,
        measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL,
      },
    ]
  })
}

const resolveEnergyIntervalTemplates = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId: number | undefined,
  context: MeterValueContext | undefined
): SampledValueTemplate[] =>
  addEnergyIntervalTemplateFallbacks(
    resolveClockAlignedTemplates(chargingStation, connectorId, evseId),
    chargingStation.stationInfo?.ocppVersion,
    context
  ).filter(template => template.measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL)

// Only active import/export quantities have a defined DC output-to-AC-input projection.
export const DC_STATION_AGGREGATION_DIRECTION: ReadonlyMap<
  MeterValueMeasurand,
  'export' | 'import'
> = new Map([
  [MeterValueMeasurand.ENERGY_ACTIVE_EXPORT_INTERVAL, 'export'],
  [MeterValueMeasurand.ENERGY_ACTIVE_EXPORT_REGISTER, 'export'],
  [MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL, 'import'],
  [MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER, 'import'],
  [MeterValueMeasurand.POWER_ACTIVE_EXPORT, 'export'],
  [MeterValueMeasurand.POWER_ACTIVE_IMPORT, 'import'],
])

export const projectSnapshotDcOutputValue = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId: number | undefined,
  location: MeterValueLocation | undefined,
  measurand: MeterValueMeasurand,
  outputValue: number,
  baselineAlreadyProjected: boolean
): number => {
  const projectionDirection = DC_STATION_AGGREGATION_DIRECTION.get(measurand)
  if (
    chargingStation.stationInfo?.currentOutType !== CurrentType.DC ||
    projectionDirection == null
  ) {
    return outputValue
  }
  const configuredEfficiency = chargingStation.stationInfo.conversionEfficiency ?? 1
  const conversionEfficiency = configuredEfficiency > 0 ? configuredEfficiency : 1
  if (evseId === 0 || (evseId == null && connectorId === 0)) {
    if (!baselineAlreadyProjected || location !== MeterValueLocation.OUTLET) return outputValue
    return projectionDirection === 'import'
      ? outputValue * conversionEfficiency
      : outputValue / conversionEfficiency
  }
  if (baselineAlreadyProjected || location !== MeterValueLocation.INLET) return outputValue
  return projectionDirection === 'import'
    ? outputValue / conversionEfficiency
    : outputValue * conversionEfficiency
}

const isLinePhase = (phase: MeterValuePhase | undefined): boolean =>
  resolveLinePhaseIndex(phase) != null

type SnapshotPhaseFamily = 'Aggregate' | 'Line' | 'LineToLine' | 'Neutral' | 'Unsupported'

const resolveSnapshotPhaseFamily = (phase: MeterValuePhase | undefined): SnapshotPhaseFamily => {
  if (phase == null) return 'Aggregate'
  if (phase === MeterValuePhase.N) return 'Neutral'
  if (isLinePhase(phase)) return 'Line'
  switch (phase) {
    case MeterValuePhase.L1_L2:
    case MeterValuePhase.L2_L3:
    case MeterValuePhase.L3_L1:
      return 'LineToLine'
    default:
      return 'Unsupported'
  }
}

/**
 * Builds the SampledValues for a per-phase / aggregate energy-interval emission.
 * @param chargingStation - Target charging station.
 * @param options - Builder knobs.
 * @param options.buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options.connectorId - Connector whose templates the values resolve against.
 * @param options.context - Optional MeterValue reading context.
 * @param options.energyWh - Total energy in Wh for the family; it is split across the phase templates by the helper.
 * @param options.evseId - Optional EVSE identifier for the lookup context.
 * @param options.projectDcForLocation - Project DC output values for the sample location.
 * @param options.templates - Templates to build SampledValues for.
 * @returns SampledValues in template order.
 */
const buildEnergyIntervalSampledValues = (
  chargingStation: ChargingStation,
  options: {
    buildVersionedSampledValue: BuildVersionedSampledValue
    connectorId: number
    context?: MeterValueContext
    energyWh: number
    evseId: number | undefined
    projectDcForLocation?: boolean
    templates: readonly SampledValueTemplate[]
  }
): SampledValue[] => {
  const {
    buildVersionedSampledValue,
    connectorId,
    context,
    energyWh,
    evseId,
    projectDcForLocation = true,
    templates,
  } = options
  const sampledValues: SampledValue[] = []
  const numberOfPhases = chargingStation.getNumberOfPhases()
  for (const template of templates) {
    const phaseFamily = resolveSnapshotPhaseFamily(template.phase)
    if (phaseFamily !== 'Aggregate' && phaseFamily !== 'Line') continue
    if (phaseFamily === 'Line') {
      const linePhaseIndex = resolveLinePhaseIndex(template.phase)
      if (
        chargingStation.stationInfo?.currentOutType !== CurrentType.AC ||
        linePhaseIndex == null ||
        linePhaseIndex > numberOfPhases
      ) {
        continue
      }
    }
    const outputValue = phaseFamily === 'Line' ? energyWh / numberOfPhases : energyWh
    const physicalValue = projectDcForLocation
      ? projectSnapshotDcOutputValue(
        chargingStation,
        connectorId,
        evseId,
        template.location,
        MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL,
        outputValue,
        false
      )
      : outputValue
    sampledValues.push(
      buildVersionedSampledValue(
        template,
        truncateTransactionIntervalValue(
          physicalValue /
            resolveMeterValueUnitDivider(
              MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL,
              template.unit
            )
        ),
        context,
        template.phase
      )
    )
  }
  return sampledValues
}

const applySnapshotRegisterValuesWithoutPhases = (
  templates: SampledValueTemplate[],
  context: MeterValueContext | undefined
): SampledValueTemplate[] => {
  const result = templates.filter(
    template =>
      (template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) !==
      MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
  )
  const families = new Map<string, SampledValueTemplate[]>()
  for (const template of templates) {
    if (
      (template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) !==
      MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
    ) {
      continue
    }
    const identity = resolveSampledValueFields(template, 0, context, template.phase)
    const key = buildSampledValueFamilyKey({
      context: identity.context,
      customData: template.customData,
      location: identity.location,
      measurand: identity.measurand,
      unit: template.unitOfMeasure?.unit ?? identity.unit,
      unitCustomData: template.unitOfMeasure?.customData,
      unitMultiplier: template.unitOfMeasure?.multiplier,
    })
    const family = families.get(key) ?? []
    family.push(template)
    families.set(key, family)
  }
  for (const family of families.values()) {
    const lineTemplates = family.filter(template => isLinePhase(template.phase))
    if (isEmpty(lineTemplates)) {
      result.push(...family)
      continue
    }
    const nonLineTemplates = family.filter(template => !isLinePhase(template.phase))
    if (nonLineTemplates.some(template => template.phase == null)) {
      result.push(...nonLineTemplates)
    } else {
      result.push({ ...lineTemplates[0], phase: undefined }, ...nonLineTemplates)
    }
  }
  return result
}

const resolveSourceBaselineRawValue = (
  source: OCPP20SampledValue,
  measurand: MeterValueMeasurand,
  phaseFamily: SnapshotPhaseFamily,
  numberOfPhases: number
): number => {
  const rawValue =
    source.value *
    resolveMeterValueUnitScale(
      measurand,
      source.unitOfMeasure?.unit,
      source.unitOfMeasure?.multiplier
    )
  if (
    (measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT ||
      measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL) &&
    source.phase == null &&
    phaseFamily === 'Line'
  ) {
    return rawValue / numberOfPhases
  }
  return rawValue
}

interface SnapshotExpansionContext {
  baseline: OCPP20SampledValue[]
  buildVersionedSampledValue: BuildVersionedSampledValue
  connectorId: number
  context: MeterValueContext | undefined
  enabledMeasurands: ReadonlySet<MeterValueMeasurand> | undefined
  energyRegister: number
  evseId: number | undefined
  idle: boolean
  intervalEnergy: number | undefined
  numberOfPhases: number
  preferBaseline: boolean
}

const resolveSnapshotIntervalEnergy = (
  connectorStatus: ConnectorStatus | undefined,
  transactional: boolean,
  preferBaseline: boolean,
  intervalBaselineKey: string
): number | undefined =>
  connectorStatus == null || !transactional || !preferBaseline
    ? undefined
    : Math.max(
      0,
      (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) -
          (connectorStatus.transactionEnergyActiveImportIntervalBaselines?.[intervalBaselineKey] ??
            0)
    ) + (connectorStatus.transactionEnergyActiveImportIntervalCarry?.[intervalBaselineKey] ?? 0)

const dedupeSnapshotTemplatesByIdentity = (
  chargingStation: ChargingStation,
  templates: SampledValueTemplate[],
  context: MeterValueContext | undefined
): SampledValueTemplate[] => {
  const templatesByIdentity = new Map<string, SampledValueTemplate>()
  const isOcpp16 = chargingStation.stationInfo?.ocppVersion === OCPPVersion.VERSION_16
  for (const template of templates) {
    const identity = resolveSampledValueFields(template, 0, context, template.phase)
    const key = JSON.stringify([
      identity.phase,
      buildSampledValueFamilyKey({
        context: identity.context,
        customData: isOcpp16 ? template.format : template.customData,
        location: identity.location,
        measurand: identity.measurand,
        unit: isOcpp16 ? identity.unit : (template.unitOfMeasure?.unit ?? identity.unit),
        unitCustomData: isOcpp16 ? undefined : template.unitOfMeasure?.customData,
        unitMultiplier: isOcpp16 ? undefined : template.unitOfMeasure?.multiplier,
      }),
    ])
    if (!templatesByIdentity.has(key)) templatesByIdentity.set(key, template)
  }
  return [...templatesByIdentity.values()]
}

const canUseLocationAgnosticStationSource = (
  chargingStation: ChargingStation,
  measurand: MeterValueMeasurand,
  preferBaseline: boolean,
  evseId: number | undefined
): boolean =>
  preferBaseline &&
  evseId === 0 &&
  (chargingStation.stationInfo?.currentOutType !== CurrentType.DC ||
    DC_STATION_AGGREGATION_DIRECTION.has(measurand))

const findSnapshotExactSource = (
  baseline: OCPP20SampledValue[],
  template: SampledValueTemplate,
  measurand: MeterValueMeasurand,
  resolvedIdentity: SampledValueFields,
  resolvedLinePhaseIndex: number | undefined,
  canUseLocationAgnostic: boolean,
  preferBaseline: boolean
): OCPP20SampledValue | undefined =>
  baseline.find(
    sample =>
      (sample.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) === measurand &&
      (sample.phase === template.phase ||
        (resolvedLinePhaseIndex != null &&
          resolveLinePhaseIndex(sample.phase) === resolvedLinePhaseIndex)) &&
      canonicalizeCustomData(sample.customData) === canonicalizeCustomData(template.customData) &&
      (sample.location === resolvedIdentity.location || canUseLocationAgnostic) &&
      (!preferBaseline ||
        areMeterValueUnitsCompatible(measurand, sample.unitOfMeasure?.unit, resolvedIdentity.unit))
  )

const findSnapshotAggregateSource = (
  baseline: OCPP20SampledValue[],
  template: SampledValueTemplate,
  measurand: MeterValueMeasurand,
  resolvedIdentity: SampledValueFields,
  canUseLocationAgnostic: boolean,
  preferBaseline: boolean
): OCPP20SampledValue | undefined =>
  baseline.find(
    sample =>
      (sample.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) === measurand &&
      sample.phase == null &&
      canonicalizeCustomData(sample.customData) === canonicalizeCustomData(template.customData) &&
      (sample.location === resolvedIdentity.location || canUseLocationAgnostic) &&
      (!preferBaseline ||
        areMeterValueUnitsCompatible(measurand, sample.unitOfMeasure?.unit, resolvedIdentity.unit))
  )

const resolveSnapshotSource = (
  exactSource: OCPP20SampledValue | undefined,
  aggregateSource: OCPP20SampledValue | undefined,
  phaseFamily: SnapshotPhaseFamily
): OCPP20SampledValue | undefined =>
  exactSource ??
  (phaseFamily === 'Aggregate' || phaseFamily === 'Line' ? aggregateSource : undefined)

const collectSnapshotPhasedPowerByLine = (
  expansion: SnapshotExpansionContext,
  template: SampledValueTemplate,
  measurand: MeterValueMeasurand,
  resolvedIdentity: SampledValueFields,
  canUseLocationAgnostic: boolean,
  source: OCPP20SampledValue | undefined,
  phaseFamily: SnapshotPhaseFamily
): Map<number, OCPP20SampledValue> => {
  const { baseline, preferBaseline } = expansion
  const phasedPowerByLine = new Map<number, OCPP20SampledValue>()
  const shouldCollectPhasedPower =
    source == null &&
    preferBaseline &&
    phaseFamily === 'Aggregate' &&
    measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT
  if (!shouldCollectPhasedPower) return phasedPowerByLine
  for (const sample of baseline) {
    const line = resolveLinePhaseIndex(sample.phase)
    if (
      line != null &&
      !phasedPowerByLine.has(line) &&
      canonicalizeCustomData(sample.customData) === canonicalizeCustomData(template.customData) &&
      sample.measurand === measurand &&
      (sample.location === resolvedIdentity.location || canUseLocationAgnostic) &&
      areMeterValueUnitsCompatible(measurand, sample.unitOfMeasure?.unit, resolvedIdentity.unit)
    ) {
      phasedPowerByLine.set(line, sample)
    }
  }
  return phasedPowerByLine
}

const isSnapshotPhaseAllowed = (
  chargingStation: ChargingStation,
  phaseFamily: SnapshotPhaseFamily,
  templatePhase: MeterValuePhase | undefined,
  numberOfPhases: number
): boolean => {
  if (phaseFamily === 'Line') {
    const linePhaseIndex = resolveLinePhaseIndex(templatePhase)
    return (
      chargingStation.stationInfo?.currentOutType === CurrentType.AC &&
      linePhaseIndex != null &&
      linePhaseIndex <= numberOfPhases
    )
  }
  if (phaseFamily === 'Neutral') {
    return chargingStation.stationInfo?.currentOutType === CurrentType.AC
  }
  return true
}

const isSnapshotTemplateSkipped = (
  chargingStation: ChargingStation,
  measurand: MeterValueMeasurand,
  phaseFamily: SnapshotPhaseFamily,
  idle: boolean,
  numberOfPhases: number
): boolean =>
  ((measurand === MeterValueMeasurand.CURRENT_IMPORT ||
    measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT) &&
    (phaseFamily === 'LineToLine' || phaseFamily === 'Neutral')) ||
  (measurand === MeterValueMeasurand.VOLTAGE &&
    phaseFamily === 'LineToLine' &&
    (numberOfPhases !== 3 || chargingStation.stationInfo?.currentOutType !== CurrentType.AC)) ||
  (measurand === MeterValueMeasurand.STATE_OF_CHARGE && (idle || phaseFamily !== 'Aggregate'))

const isSnapshotRandomCurrentPowerTemplate = (
  template: SampledValueTemplate,
  measurand: MeterValueMeasurand,
  source: OCPP20SampledValue | undefined,
  phaseFamily: SnapshotPhaseFamily
): boolean =>
  (measurand === MeterValueMeasurand.CURRENT_IMPORT ||
    measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT) &&
  (isNotEmptyString(template.value) ||
    (source == null && (phaseFamily === 'Aggregate' || phaseFamily === 'Line')))

const resolveRandomCurrentPowerRawValue = (
  chargingStation: ChargingStation,
  expansion: SnapshotExpansionContext,
  measurand: MeterValueMeasurand,
  template: SampledValueTemplate,
  phaseFamily: SnapshotPhaseFamily
): number => {
  const { connectorId, evseId, idle, numberOfPhases } = expansion
  if (idle) return 0
  const divider = resolveMeterValueUnitDivider(measurand, template.unit)
  let maximumValue: number
  if (measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT) {
    const linePhaseFactor = phaseFamily === 'Line' ? numberOfPhases : 1
    maximumValue =
      chargingStation.getConnectorMaximumAvailablePower(connectorId, evseId) /
      linePhaseFactor /
      divider
  } else if (chargingStation.stationInfo?.currentOutType === CurrentType.AC) {
    maximumValue = ACElectricUtils.amperagePerPhaseFromPower(
      numberOfPhases,
      chargingStation.getConnectorMaximumAvailablePower(connectorId, evseId),
      chargingStation.getVoltageOut()
    )
  } else {
    maximumValue = DCElectricUtils.amperage(
      chargingStation.getConnectorMaximumAvailablePower(connectorId, evseId),
      chargingStation.getVoltageOut()
    )
  }
  const minimumValue = template.minimumValue ?? 0
  const value = isNotEmptyString(template.value)
    ? getRandomFloatFluctuatedRounded(
      getLimitFromSampledValueTemplateCustomValue(template.value, maximumValue, minimumValue, {
        fallbackValue: minimumValue,
        limitationEnabled: chargingStation.stationInfo?.customValueLimitationMeterValues,
      }),
      template.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
    )
    : getRandomFloatRounded(minimumValue, maximumValue)
  return value * divider
}

const resolveSnapshotRegisterRawValue = (
  expansion: SnapshotExpansionContext,
  measurand: MeterValueMeasurand,
  source: OCPP20SampledValue | undefined,
  phaseFamily: SnapshotPhaseFamily
): number | undefined => {
  const { energyRegister, evseId, numberOfPhases, preferBaseline } = expansion
  if (evseId !== 0 && source != null && preferBaseline) {
    return (
      source.value *
      resolveMeterValueUnitScale(
        measurand,
        source.unitOfMeasure?.unit,
        source.unitOfMeasure?.multiplier
      )
    )
  }
  if (phaseFamily === 'Aggregate') return energyRegister
  if (phaseFamily === 'Line') return energyRegister / numberOfPhases
  return undefined
}

const resolveSnapshotTemplateValueRawValue = (
  chargingStation: ChargingStation,
  expansion: SnapshotExpansionContext,
  measurand: MeterValueMeasurand,
  template: SampledValueTemplate,
  phaseFamily: SnapshotPhaseFamily,
  source: OCPP20SampledValue | undefined
): number | undefined => {
  const { numberOfPhases } = expansion
  if (measurand === MeterValueMeasurand.VOLTAGE && isNotEmptyString(template.value)) {
    return getRandomFloatFluctuatedRounded(
      convertToFloat(template.value),
      template.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
    )
  }
  if (measurand === MeterValueMeasurand.STATE_OF_CHARGE && isNotEmptyString(template.value)) {
    return getRandomFloatFluctuatedRounded(
      convertToInt(template.value),
      template.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
    )
  }
  if (isSnapshotRandomCurrentPowerTemplate(template, measurand, source, phaseFamily)) {
    return resolveRandomCurrentPowerRawValue(
      chargingStation,
      expansion,
      measurand,
      template,
      phaseFamily
    )
  }
  if (
    measurand === MeterValueMeasurand.STATE_OF_CHARGE &&
    source == null &&
    isValidRandomIntBounds(template.minimumValue ?? 0, Constants.SOC_MAXIMUM_PERCENT)
  ) {
    return randomInt(template.minimumValue ?? 0, Constants.SOC_MAXIMUM_PERCENT + 1)
  }
  if (source != null) {
    return resolveSourceBaselineRawValue(source, measurand, phaseFamily, numberOfPhases)
  }
  if (isNotEmptyString(template.value)) {
    return (
      getRandomFloatFluctuatedRounded(
        convertToFloat(template.value),
        template.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
      ) * resolveMeterValueUnitDivider(measurand, template.unit)
    )
  }
  if (measurand === MeterValueMeasurand.VOLTAGE) {
    const nominal =
      phaseFamily === 'LineToLine'
        ? chargingStation.getVoltageOut() * Math.sqrt(3)
        : chargingStation.getVoltageOut()
    return getRandomFloatFluctuatedRounded(
      nominal,
      template.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
    )
  }
  return undefined
}

const resolveSnapshotRawValue = (
  chargingStation: ChargingStation,
  expansion: SnapshotExpansionContext,
  measurand: MeterValueMeasurand,
  template: SampledValueTemplate,
  phaseFamily: SnapshotPhaseFamily,
  source: OCPP20SampledValue | undefined,
  phasedPower: number | undefined
): number | undefined => {
  const { idle, intervalEnergy, numberOfPhases, preferBaseline } = expansion
  if (measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL) {
    if (intervalEnergy != null) {
      return phaseFamily === 'Line' ? intervalEnergy / numberOfPhases : intervalEnergy
    }
  } else if (measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) {
    return resolveSnapshotRegisterRawValue(expansion, measurand, source, phaseFamily)
  } else if (
    (measurand === MeterValueMeasurand.CURRENT_IMPORT ||
      measurand === MeterValueMeasurand.VOLTAGE) &&
    phaseFamily === 'Neutral'
  ) {
    return 0
  }
  if (isSnapshotTemplateSkipped(chargingStation, measurand, phaseFamily, idle, numberOfPhases)) {
    return undefined
  }
  if (source != null && preferBaseline) {
    return resolveSourceBaselineRawValue(source, measurand, phaseFamily, numberOfPhases)
  }
  if (phasedPower != null) return phasedPower
  return resolveSnapshotTemplateValueRawValue(
    chargingStation,
    expansion,
    measurand,
    template,
    phaseFamily,
    source
  )
}

const finalizeSnapshotSampledValue = (
  chargingStation: ChargingStation,
  expansion: SnapshotExpansionContext,
  template: SampledValueTemplate,
  measurand: MeterValueMeasurand,
  location: MeterValueLocation | undefined,
  rawValue: number
): SampledValue => {
  const {
    buildVersionedSampledValue,
    connectorId,
    context: meterValueContext,
    evseId,
    preferBaseline,
  } = expansion
  const physicalValue = projectSnapshotDcOutputValue(
    chargingStation,
    connectorId,
    evseId,
    location,
    measurand,
    rawValue,
    preferBaseline
  )
  const unitValue = physicalValue / resolveMeterValueUnitDivider(measurand, template.unit)
  const value =
    measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
      ? truncateTransactionIntervalValue(unitValue)
      : roundTo(unitValue, 2)
  return buildVersionedSampledValue(template, value, meterValueContext)
}

const buildSnapshotSampledValue = (
  chargingStation: ChargingStation,
  template: SampledValueTemplate,
  expansion: SnapshotExpansionContext
): SampledValue | undefined => {
  const {
    baseline,
    context: meterValueContext,
    enabledMeasurands,
    evseId,
    numberOfPhases,
    preferBaseline,
  } = expansion
  const measurand = template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
  if (enabledMeasurands != null && !enabledMeasurands.has(measurand)) return undefined
  const phaseFamily = resolveSnapshotPhaseFamily(template.phase)
  if (phaseFamily === 'Unsupported') return undefined
  if (!isSnapshotPhaseAllowed(chargingStation, phaseFamily, template.phase, numberOfPhases)) {
    return undefined
  }
  const resolvedIdentity = resolveSampledValueFields(template, 0, meterValueContext, template.phase)
  const canUseLocationAgnostic = canUseLocationAgnosticStationSource(
    chargingStation,
    measurand,
    preferBaseline,
    evseId
  )
  const resolvedLinePhaseIndex = resolveLinePhaseIndex(template.phase)
  const exactSource = findSnapshotExactSource(
    baseline,
    template,
    measurand,
    resolvedIdentity,
    resolvedLinePhaseIndex,
    canUseLocationAgnostic,
    preferBaseline
  )
  const aggregateSource = findSnapshotAggregateSource(
    baseline,
    template,
    measurand,
    resolvedIdentity,
    canUseLocationAgnostic,
    preferBaseline
  )
  const source = resolveSnapshotSource(exactSource, aggregateSource, phaseFamily)
  const phasedPowerByLine = collectSnapshotPhasedPowerByLine(
    expansion,
    template,
    measurand,
    resolvedIdentity,
    canUseLocationAgnostic,
    source,
    phaseFamily
  )
  const phasedPower =
    phasedPowerByLine.size >= numberOfPhases
      ? [...phasedPowerByLine.values()].reduce(
          (total, sample) =>
            total +
            sample.value *
              resolveMeterValueUnitScale(
                measurand,
                sample.unitOfMeasure?.unit,
                sample.unitOfMeasure?.multiplier
              ),
          0
        )
      : undefined
  const rawValue = resolveSnapshotRawValue(
    chargingStation,
    expansion,
    measurand,
    template,
    phaseFamily,
    source,
    phasedPower
  )
  if (rawValue == null) return undefined
  return finalizeSnapshotSampledValue(
    chargingStation,
    expansion,
    template,
    measurand,
    resolvedIdentity.location,
    rawValue
  )
}

const expandClockAlignedSnapshotSamples = (
  chargingStation: ChargingStation,
  options: {
    baseline: OCPP20SampledValue[]
    buildVersionedSampledValue: BuildVersionedSampledValue
    connectorId: number
    context: MeterValueContext | undefined
    energyRegisterWhOverride?: number
    evseId: number | undefined
    idle: boolean
    measurandsKey: ConfigurationKeyType | undefined
    preferBaseline?: boolean
    registerValuesWithoutPhases: boolean
    sampledValueTemplates?: SampledValueTemplate[]
    transactional: boolean
  }
): SampledValue[] => {
  const {
    baseline,
    buildVersionedSampledValue,
    connectorId,
    context,
    energyRegisterWhOverride,
    evseId,
    idle,
    measurandsKey,
    preferBaseline = false,
    registerValuesWithoutPhases,
    sampledValueTemplates,
    transactional,
  } = options
  const enabledMeasurands = resolveEnabledMeasurands(chargingStation, measurandsKey)
  const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
  const energyRegister = Math.max(
    0,
    energyRegisterWhOverride ??
      (transactional && chargingStation.stationInfo?.meteringPerTransaction === true
        ? (connectorStatus?.transactionEnergyActiveImportRegisterValue ?? 0)
        : (connectorStatus?.energyActiveImportRegisterValue ?? 0))
  )
  const numberOfPhases = Math.max(1, chargingStation.getNumberOfPhases())
  const intervalBaselineKey = isOCPP20x(chargingStation.stationInfo?.ocppVersion)
    ? (measurandsKey ?? 'default')
    : 'default'
  const intervalEnergy = resolveSnapshotIntervalEnergy(
    connectorStatus,
    transactional,
    preferBaseline,
    intervalBaselineKey
  )
  const expanded: SampledValue[] = []
  const resolvedTemplates: SampledValueTemplate[] = (
    sampledValueTemplates ?? resolveClockAlignedTemplates(chargingStation, connectorId, evseId)
  ).map((template): SampledValueTemplate => {
    const measurand = template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
    return evseId === 0 && template.location == null && isElectricalMeasurand(measurand)
      ? { ...template, location: MeterValueLocation.INLET }
      : template
  })
  const templatesWithIntervalFallback =
    enabledMeasurands?.has(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL) === true
      ? addEnergyIntervalTemplateFallbacks(
        resolvedTemplates,
        chargingStation.stationInfo?.ocppVersion,
        context
      )
      : resolvedTemplates
  const templatesBeforePhaseSuppression =
    sampledValueTemplates == null
      ? templatesWithIntervalFallback
      : dedupeSnapshotTemplatesByIdentity(chargingStation, templatesWithIntervalFallback, context)
  const templates = registerValuesWithoutPhases
    ? applySnapshotRegisterValuesWithoutPhases(templatesBeforePhaseSuppression, context)
    : templatesBeforePhaseSuppression
  const expansion: SnapshotExpansionContext = {
    baseline,
    buildVersionedSampledValue,
    connectorId,
    context,
    enabledMeasurands,
    energyRegister,
    evseId,
    idle,
    intervalEnergy,
    numberOfPhases,
    preferBaseline,
  }
  for (const template of templates) {
    const sampledValue = buildSnapshotSampledValue(chargingStation, template, expansion)
    if (sampledValue != null) expanded.push(sampledValue)
  }
  return applyClockAlignedVoltageControls(
    chargingStation,
    expanded,
    buildVersionedSampledValue,
    context
  )
}

const getSampledValueUnit = (
  sampledValue: SampledValue
): NonNullable<OCPP20UnitOfMeasure['unit']> | OCPP16MeterValueUnit | undefined =>
  isOCPP20SampledValue(sampledValue) ? sampledValue.unitOfMeasure?.unit : sampledValue.unit

const getSampledValueCustomData = (sampledValue: SampledValue): CustomDataType | undefined =>
  isOCPP20SampledValue(sampledValue) ? sampledValue.customData : undefined

const getSampledValueFormat = (sampledValue: SampledValue): OCPP16MeterValueFormat | undefined =>
  isOCPP20SampledValue(sampledValue) ? undefined : sampledValue.format

const applyClockAlignedVoltageControls = (
  chargingStation: ChargingStation,
  sampledValues: SampledValue[],
  buildVersionedSampledValue: BuildVersionedSampledValue,
  context: MeterValueContext | undefined
): SampledValue[] => {
  if (
    chargingStation.getNumberOfPhases() !== 3 ||
    chargingStation.stationInfo?.currentOutType !== CurrentType.AC
  ) {
    return sampledValues
  }
  const aggregateVoltages = sampledValues.filter(
    sample => sample.measurand === MeterValueMeasurand.VOLTAGE && sample.phase == null
  )
  if (isEmpty(aggregateVoltages)) return sampledValues
  const configuredPhaseSamples = sampledValues.filter(
    sample => sample.measurand === MeterValueMeasurand.VOLTAGE && sample.phase != null
  )
  const automaticSamples: SampledValue[] = []
  for (const aggregateVoltage of aggregateVoltages) {
    const configuredPhases = new Set(
      configuredPhaseSamples
        .filter(
          sample =>
            sample.context === aggregateVoltage.context &&
            canonicalizeCustomData(getSampledValueCustomData(sample)) ===
              canonicalizeCustomData(getSampledValueCustomData(aggregateVoltage)) &&
            getSampledValueFormat(sample) === getSampledValueFormat(aggregateVoltage) &&
            sample.location === aggregateVoltage.location &&
            getSampledValueUnit(sample) === getSampledValueUnit(aggregateVoltage)
        )
        .map(sample => sample.phase)
    )
    const template: SampledValueTemplate = {
      ...(isOCPP20SampledValue(aggregateVoltage)
        ? {
            customData: aggregateVoltage.customData,
            unit: getSampledValueUnit(aggregateVoltage),
            unitOfMeasure: aggregateVoltage.unitOfMeasure,
          }
        : { format: aggregateVoltage.format, unit: aggregateVoltage.unit }),
      context: aggregateVoltage.context,
      location: aggregateVoltage.location,
      measurand: aggregateVoltage.measurand,
      phase: aggregateVoltage.phase,
    }
    const addPhase = (phase: MeterValuePhase, value: number): void => {
      if (!configuredPhases.has(phase)) {
        automaticSamples.push(
          buildVersionedSampledValue(template, roundTo(value, 2), context, phase)
        )
      }
    }
    const aggregateValue =
      convertToFloat(aggregateVoltage.value) *
      resolveMeterValueUnitScale(
        MeterValueMeasurand.VOLTAGE,
        isOCPP20SampledValue(aggregateVoltage)
          ? aggregateVoltage.unitOfMeasure?.unit
          : aggregateVoltage.unit,
        isOCPP20SampledValue(aggregateVoltage)
          ? aggregateVoltage.unitOfMeasure?.multiplier
          : undefined
      )
    addPhase(MeterValuePhase.L1_N, aggregateValue)
    addPhase(MeterValuePhase.L2_N, aggregateValue)
    addPhase(MeterValuePhase.L3_N, aggregateValue)
    if (chargingStation.stationInfo.phaseLineToLineVoltageMeterValues === true) {
      const lineToLineVoltage = aggregateValue * Math.sqrt(3)
      addPhase(MeterValuePhase.L1_L2, lineToLineVoltage)
      addPhase(MeterValuePhase.L2_L3, lineToLineVoltage)
      addPhase(MeterValuePhase.L3_L1, lineToLineVoltage)
    }
  }
  const retainedSamples =
    chargingStation.stationInfo.mainVoltageMeterValues === true
      ? sampledValues
      : sampledValues.filter(
        sample => !(sample.measurand === MeterValueMeasurand.VOLTAGE && sample.phase == null)
      )
  return [...retainedSamples, ...automaticSamples]
}
/**
 * Builds a complete MeterValue with all configured measurands for a transaction.
 * @param chargingStation - Target charging station
 * @param options - Build configuration.
 * @param options.transactionId - Active transaction identifier
 * @param options.interval - Meter value sampling interval in milliseconds
 * @param options.measurandsKey - Configuration key for the sampled measurands list
 * @param options.context - Meter value reading context
 * @param options.debug - Enable debug logging for measurand validation
 * @param options.identity - Optional direct connector/EVSE identity for EVSE-local connector ids
 * @returns Populated MeterValue object
 */
export const buildMeterValue = (
  chargingStation: ChargingStation,
  options: {
    context?: MeterValueContext
    debug?: boolean
    identity?: Pick<
      ResolvedMeterValueIdentity,
      | 'advanceEnergy'
      | 'connectorId'
      | 'deferEnergyInterval'
      | 'energyElapsedInterval'
      | 'energyIntervalWhOverride'
      | 'energyNominalInterval'
      | 'energyRegisterWhOverride'
      | 'evseId'
      | 'projectDcForLocation'
      | 'snapshot'
      | 'suppressSigning'
      | 'timestamp'
    >
    interval: number
    measurandsKey?: ConfigurationKeyType
    transactionId?: number | string
  }
): MeterValue => {
  const { context, debug = false, identity, interval, measurandsKey, transactionId } = options
  if (transactionId == null && identity?.connectorId == null) {
    return buildEmptyMeterValue()
  }
  return buildIdentifiedMeterValue(
    chargingStation,
    {
      ...identity,
      ...(identity?.snapshot === true && { commitState: false }),
      ...(transactionId != null && { transactionId }),
    },
    interval,
    measurandsKey,
    context,
    debug,
    OCPP20ComponentName.SampledDataCtrlr
  )
}

/**
 * Builds a complete OCPP 2.0 MeterValue for a directly identified connector.
 * Active connectors may provide a transaction id to preserve coherent and
 * aligned-signing semantics; idle connectors omit it and remain governed by
 * the aligned `SignReadings` policy.
 * @param chargingStation - Target charging station.
 * @param identity - Direct connector/EVSE identification.
 * @param identity.advanceEnergy - Whether this aligned sample owns energy accumulation.
 * @param identity.commitState - Whether the rendered snapshot commits meter state.
 * @param identity.connectorId - Connector identifier.
 * @param identity.deferEnergyInterval - Whether to retain interval energy for later delivery.
 * @param identity.energyElapsedInterval - Physical energy interval for this observation.
 * @param identity.energyIntervalWhOverride - Authoritative interval energy for this sample.
 * @param identity.energyNominalInterval - Physical energy integration interval in milliseconds.
 * @param identity.energyRegisterWhOverride - Optional station-level aggregate energy in Wh.
 * @param identity.idle - Whether the aggregate meter point is idle.
 * @param identity.sampledValueBaseline - Optional pre-aggregated physical samples.
 * @param identity.sampledValueTemplates - Optional aggregate template union.
 * @param identity.suppressSigning - Whether this sample is not delivered and must not consume signing state.
 * @param identity.evseId - EVSE identifier.
 * @param identity.timestamp - Optional UTC slot timestamp shared across the aligned sweep.
 * @param identity.transactionId - Optional active transaction identifier.
 * @param interval - Clock-aligned data interval in milliseconds
 * @param measurandsKey - Configuration key for the sampled measurands list
 * @param context - Meter value reading context (Sample.Clock for aligned data)
 * @returns Populated OCPP 2.0 MeterValue object
 */
export const buildClockAlignedConnectorMeterValue = (
  chargingStation: ChargingStation,
  identity: {
    advanceEnergy?: boolean
    commitState?: boolean
    connectorId: number
    deferEnergyInterval?: boolean
    energyElapsedInterval?: number
    energyIntervalWhOverride?: number
    energyNominalInterval?: number
    energyRegisterWhOverride?: number
    evseId: number
    idle?: boolean
    sampledValueBaseline?: OCPP20SampledValue[]
    sampledValueTemplates?: SampledValueTemplate[]
    suppressSigning?: boolean
    timestamp?: Date
    transactionId?: number | string
  },
  interval: number,
  measurandsKey?: ConfigurationKeyType,
  context?: MeterValueContext
): OCPP20MeterValue => {
  if (!isOCPP20x(chargingStation.stationInfo?.ocppVersion)) {
    throw new OCPPError(
      ErrorType.INTERNAL_ERROR,
      `Cannot build clock-aligned MeterValue for OCPP version ${String(chargingStation.stationInfo?.ocppVersion)}`,
      RequestCommand.METER_VALUES
    )
  }
  const meterValue = buildIdentifiedMeterValue(
    chargingStation,
    { ...identity, commitState: identity.commitState ?? true, snapshot: true },
    interval,
    measurandsKey,
    context,
    false,
    OCPP20ComponentName.AlignedDataCtrlr
  )
  assertMeterValueBuilderResult(meterValue, OCPPVersion.VERSION_201)
  return meterValue
}

/**
 * Shared append context threaded through the random/fixed measurand helpers of
 * {@link buildIdentifiedMeterValue}. Groups the values every helper reads from
 * the caller so each helper signature stays focused on its own knobs.
 */
interface MeterValueAppendContext {
  buildVersionedSampledValue: BuildVersionedSampledValue
  connectorId: number
  connectorStatus: ConnectorStatus | undefined
  context: MeterValueContext | undefined
  debug: boolean
  evseId: number | undefined
  measurandsKey: ConfigurationKeyType | undefined
  meterValue: { sampledValue: SampledValue[]; timestamp: Date }
  snapshot: boolean
}

/**
 * Flips the one-time public-key flag on the connector status for transactional,
 * non-snapshot, non-suppressed signed builds. Shared by the coherent and
 * random/fixed paths so the guard stays identical.
 * @param connectorStatus - Connector status to mutate, if any.
 * @param signingState - Dispatch signing state carrying the public-key-included flag.
 * @param signingState.publicKeyIncluded - Whether a signed public key was emitted.
 * @param snapshot - Whether this is a clock-aligned snapshot build.
 * @param suppressSigning - Whether signing (and thus the flag) is suppressed.
 * @param transactionId - Active transaction identifier, if any.
 */
const markPublicKeySentInTransaction = (
  connectorStatus: ConnectorStatus | undefined,
  signingState: { publicKeyIncluded: boolean },
  snapshot: boolean,
  suppressSigning: boolean,
  transactionId: number | string | undefined
): void => {
  if (
    !snapshot &&
    !suppressSigning &&
    transactionId != null &&
    signingState.publicKeyIncluded &&
    connectorStatus != null
  ) {
    connectorStatus.publicKeySentInTransaction = true
  }
}

/**
 * Stamps the transaction-begin energy timestamp when the build commits state.
 * @param connectorStatus - Connector status to mutate, if any.
 * @param commitState - Whether this build commits meter state.
 * @param transactionBegin - Whether this is the transaction-begin reading.
 * @param timestamp - Timestamp stamped on the transaction energy register.
 */
const commitTransactionBeginEnergyTimestamp = (
  connectorStatus: ConnectorStatus | undefined,
  commitState: boolean,
  transactionBegin: boolean,
  timestamp: Date
): void => {
  if (commitState && transactionBegin && connectorStatus != null) {
    connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = timestamp
  }
}

/**
 * Builds the clock-aligned MeterValue straight from a resolved snapshot
 * baseline, validating the emitted SampledValues against the station OCPP
 * version. Mutates `signingConfig.timestamp` to the sample timestamp.
 * @param chargingStation - Target charging station.
 * @param options - Build configuration.
 * @param options.baseline - Pre-aggregated physical samples to expand.
 * @param options.buildSignedVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options.connectorId - Resolved connector identifier.
 * @param options.context - MeterValue reading context.
 * @param options.evseId - Resolved EVSE identifier.
 * @param options.identity - Resolved meter-value identity.
 * @param options.measurandsKey - Configuration key for the sampled measurands list.
 * @param options.registerValuesWithoutPhases - Whether register values without phases are enabled.
 * @param options.signingConfig - Signing configuration mutated in place, if any.
 * @returns The expanded clock-aligned MeterValue.
 */
const buildClockAlignedBaselineMeterValue = (
  chargingStation: ChargingStation,
  options: {
    baseline: OCPP20SampledValue[]
    buildSignedVersionedSampledValue: BuildVersionedSampledValue
    connectorId: number
    context: MeterValueContext | undefined
    evseId: number | undefined
    identity: ResolvedMeterValueIdentity
    measurandsKey: ConfigurationKeyType | undefined
    registerValuesWithoutPhases: boolean
    signingConfig: SampledValueSigningConfig | undefined
  }
): MeterValue => {
  const {
    baseline,
    buildSignedVersionedSampledValue,
    connectorId,
    context,
    evseId,
    identity,
    measurandsKey,
    registerValuesWithoutPhases,
    signingConfig,
  } = options
  const timestamp = identity.timestamp ?? new Date()
  if (signingConfig != null) signingConfig.timestamp = timestamp
  const sampledValue = expandClockAlignedSnapshotSamples(chargingStation, {
    baseline,
    buildVersionedSampledValue: buildSignedVersionedSampledValue,
    connectorId,
    context,
    energyRegisterWhOverride: identity.energyRegisterWhOverride,
    evseId,
    idle: identity.idle ?? true,
    measurandsKey,
    preferBaseline: true,
    registerValuesWithoutPhases,
    sampledValueTemplates: identity.sampledValueTemplates,
    transactional: identity.transactionId != null,
  })
  if (isOCPP20x(chargingStation.stationInfo?.ocppVersion)) {
    if (!sampledValue.every(isOCPP20SampledValue)) {
      throw new BaseError('Clock-aligned snapshot contains OCPP 1.6 SampledValues for OCPP 2.0.x')
    }
    return { sampledValue, timestamp }
  }
  if (!sampledValue.every(isOCPP16SampledValue)) {
    throw new BaseError('Clock-aligned snapshot contains OCPP 2.0.x SampledValues for OCPP 1.6')
  }
  return { sampledValue, timestamp }
}

/**
 * Builds the MeterValue for an active coherent session, covering both the
 * committing and snapshot coherent builders, the optional clock-aligned
 * voltage-control pass and the public-key flag. Mutates `signingConfig` and
 * `connectorStatus` in place.
 * @param chargingStation - Target charging station.
 * @param options - Build configuration.
 * @param options.buildSignedVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options.commitState - Whether this build commits meter state.
 * @param options.connectorStatus - Connector status override, if any.
 * @param options.context - MeterValue reading context.
 * @param options.evseId - Resolved EVSE identifier.
 * @param options.identity - Resolved meter-value identity.
 * @param options.interval - Clock-aligned data interval in milliseconds.
 * @param options.intervalBaselineKey - Interval baseline key for energy accounting.
 * @param options.measurandsKey - Configuration key for the sampled measurands list.
 * @param options.registerValuesWithoutPhases - Whether register values without phases are enabled.
 * @param options.session - Active coherent session.
 * @param options.signingConfig - Signing configuration mutated in place, if any.
 * @param options.signingState - Dispatch signing state carrying the public-key-included flag.
 * @param options.signingState.publicKeyIncluded - Whether a signed public key was emitted.
 * @param options.snapshot - Whether this is a clock-aligned snapshot build.
 * @param options.suppressSigning - Whether signing is suppressed.
 * @param options.transactionBegin - Whether this is the transaction-begin reading.
 * @returns The coherent MeterValue.
 */
const buildCoherentModeMeterValue = (
  chargingStation: ChargingStation,
  options: {
    buildSignedVersionedSampledValue: BuildVersionedSampledValue
    commitState: boolean
    connectorStatus: ConnectorStatus | undefined
    context: MeterValueContext | undefined
    evseId: number | undefined
    identity: ResolvedMeterValueIdentity
    interval: number
    intervalBaselineKey: string
    measurandsKey: ConfigurationKeyType | undefined
    registerValuesWithoutPhases: boolean
    session: CoherentSession
    signingConfig: SampledValueSigningConfig | undefined
    signingState: { publicKeyIncluded: boolean }
    snapshot: boolean
    suppressSigning: boolean
    transactionBegin: boolean
  }
): MeterValue => {
  const {
    buildSignedVersionedSampledValue,
    commitState,
    connectorStatus,
    context,
    evseId,
    identity,
    interval,
    intervalBaselineKey,
    measurandsKey,
    registerValuesWithoutPhases,
    session,
    signingConfig,
    signingState,
    snapshot,
    suppressSigning,
    transactionBegin,
  } = options
  const timestamp = identity.timestamp ?? new Date()
  if (signingConfig != null) signingConfig.timestamp = timestamp
  const enabledMeasurands = resolveEnabledMeasurands(chargingStation, measurandsKey)
  const advanceEnergy =
    identity.snapshot === true ? identity.advanceEnergy === true : identity.advanceEnergy !== false
  const coherentMeterValue = commitState
    ? buildCoherentMeterValue(
      chargingStation,
      session,
      buildSignedVersionedSampledValue,
      {
        intervalMs: interval,
        nowMs: identity.timestamp?.getTime() ?? Date.now(),
        rootSeed: resolveRootSeed(chargingStation.stationInfo),
      },
      {
        commitEnergyRegisters: advanceEnergy,
        connectorStatusOverride: connectorStatus,
        context,
        deferEnergyInterval: identity.deferEnergyInterval === true,
        enabledMeasurands,
        evseIdOverride: evseId,
        explicitEnergyRegisterWhOverride: identity.energyRegisterWhOverride,
        intervalBaselineKey,
        registerValuesWithoutPhases,
        timestamp,
        useTransactionEnergyRegister:
            identity.transactionId != null &&
            chargingStation.stationInfo?.meteringPerTransaction === true,
      }
    )
    : buildCoherentMeterValueSnapshot(chargingStation, session, buildSignedVersionedSampledValue, {
      connectorStatusOverride: connectorStatus,
      context,
      enabledMeasurands,
      energyRegisterWhOverride: identity.energyRegisterWhOverride,
      evseIdOverride: evseId,
      intervalBaselineKey,
      registerValuesWithoutPhases,
      timestamp,
    })
  commitTransactionBeginEnergyTimestamp(
    connectorStatus,
    commitState,
    transactionBegin,
    coherentMeterValue.timestamp
  )
  if (snapshot) {
    const version = chargingStation.stationInfo?.ocppVersion
    const controlledSampledValues = applyClockAlignedVoltageControls(
      chargingStation,
      coherentMeterValue.sampledValue,
      buildSignedVersionedSampledValue,
      context
    )
    const controlledMeterValue = {
      ...coherentMeterValue,
      sampledValue: controlledSampledValues,
    } as MeterValue
    if (version === OCPPVersion.VERSION_16) {
      assertMeterValueBuilderResult(controlledMeterValue, OCPPVersion.VERSION_16)
    } else {
      assertMeterValueBuilderResult(controlledMeterValue, OCPPVersion.VERSION_201)
    }
    coherentMeterValue.sampledValue = controlledMeterValue.sampledValue
  }
  // Only transactional builds may flip the one-time public-key flag. A
  // coherent session always carries a transactionId, but guard explicitly to
  // stay symmetric with the random/fixed path below and robust to any future
  // coherent-session model change.
  markPublicKeySentInTransaction(
    connectorStatus,
    signingState,
    snapshot,
    suppressSigning,
    identity.transactionId
  )
  return coherentMeterValue
}

/**
 * Appends the SoC SampledValue for transactional builds; idle connectors skip it.
 * @param chargingStation - Target charging station.
 * @param context - Shared append context (see {@link MeterValueAppendContext}).
 * @param transactionId - Active transaction identifier; SoC is skipped when null.
 */
const appendSocSampledValue = (
  chargingStation: ChargingStation,
  context: MeterValueAppendContext,
  transactionId: number | string | undefined
): void => {
  if (transactionId == null) return
  const socMeasurand = buildSocMeasurandValue(
    chargingStation,
    context.connectorId,
    context.evseId,
    context.measurandsKey,
    context.snapshot
  )
  if (socMeasurand == null) return
  const socSampledValue = context.buildVersionedSampledValue(
    socMeasurand.template,
    socMeasurand.value,
    context.context
  )
  context.meterValue.sampledValue.push(socSampledValue)
  validateMeasurandValue(chargingStation, {
    connectorId: context.connectorId,
    debug: context.debug,
    maxValue: Constants.SOC_MAXIMUM_PERCENT,
    measurand: socSampledValue.measurand,
    minValue: socMeasurand.template.minimumValue ?? 0,
    value: convertToInt(socSampledValue.value),
  })
}

/**
 * Appends the main and per-phase Voltage SampledValues, plus line-to-line when enabled.
 * @param chargingStation - Target charging station.
 * @param context - Shared append context (see {@link MeterValueAppendContext}).
 */
const appendVoltageMeasurandValues = (
  chargingStation: ChargingStation,
  context: MeterValueAppendContext
): void => {
  const voltageMeasurand = buildVoltageMeasurandValue(
    chargingStation,
    context.connectorId,
    context.evseId,
    context.measurandsKey,
    context.snapshot
  )
  if (voltageMeasurand == null) return
  addMainVoltageToMeterValue(
    chargingStation,
    context.meterValue,
    voltageMeasurand,
    context.buildVersionedSampledValue,
    context.context
  )
  for (
    let phase = 1;
    chargingStation.getNumberOfPhases() === 3 && phase <= chargingStation.getNumberOfPhases();
    phase++
  ) {
    addPhaseVoltageToMeterValue(chargingStation, {
      buildVersionedSampledValue: context.buildVersionedSampledValue,
      connectorId: context.connectorId,
      connectorLocalFallback: context.snapshot,
      context: context.context,
      evseId: context.evseId,
      mainVoltageData: voltageMeasurand,
      measurandsKey: context.measurandsKey,
      meterValue: context.meterValue,
      nominalVoltage: chargingStation.getVoltageOut(),
      noTemplateFallback: voltageMeasurand.value,
      phaseLabel: LINE_TO_NEUTRAL_PHASES[phase - 1],
    })
    if (chargingStation.stationInfo?.phaseLineToLineVoltageMeterValues === true) {
      const lineToLineLabel = LINE_TO_LINE_PHASES[phase - 1]
      // `V_LL = sqrt(3) * V_LN` in a balanced 3-phase Y system; the
      // sqrt(3) factor comes from the 30-degree phase separation, not
      // from the phase count itself. Emitting L-L values makes physical
      // sense only for `numberOfPhases === 3`; single-phase has no L-L
      // pair, and `numberOfPhases === 2` is unsupported by contract.
      const lineToLineNominalVoltage = roundTo(Math.sqrt(3) * chargingStation.getVoltageOut(), 2)
      addPhaseVoltageToMeterValue(chargingStation, {
        buildVersionedSampledValue: context.buildVersionedSampledValue,
        connectorId: context.connectorId,
        connectorLocalFallback: context.snapshot,
        context: context.context,
        evseId: context.evseId,
        mainVoltageData: voltageMeasurand,
        measurandsKey: context.measurandsKey,
        meterValue: context.meterValue,
        nominalVoltage: lineToLineNominalVoltage,
        noTemplateFallback: undefined,
        phaseLabel: lineToLineLabel,
      })
    }
  }
}

/**
 * Appends the aggregate and per-phase Power.Active.Import SampledValues with range validation.
 * @param chargingStation - Target charging station.
 * @param context - Shared append context (see {@link MeterValueAppendContext}).
 * @param idle - Whether the connector is idle (no transaction).
 */
const appendPowerMeasurandValues = (
  chargingStation: ChargingStation,
  context: MeterValueAppendContext,
  idle: boolean
): void => {
  const powerMeasurand = buildPowerMeasurandValue(
    chargingStation,
    context.connectorId,
    context.evseId,
    context.measurandsKey,
    idle,
    context.snapshot
  )
  if (powerMeasurand?.values.allPhases == null) return
  const unitDivider =
    powerMeasurand.template.unit === MeterValueUnit.KILO_WATT ? Constants.UNIT_DIVIDER_KILO : 1
  const connectorMaximumAvailablePower = chargingStation.getConnectorMaximumAvailablePower(
    context.connectorId,
    context.evseId
  )
  const connectorMaximumPower = Math.round(connectorMaximumAvailablePower)
  const connectorMinimumPower = idle ? 0 : Math.round(powerMeasurand.template.minimumValue ?? 0)
  context.meterValue.sampledValue.push(
    context.buildVersionedSampledValue(
      powerMeasurand.template,
      powerMeasurand.values.allPhases,
      context.context
    )
  )
  const sampledValuesIndex = context.meterValue.sampledValue.length - 1
  validateMeasurandValue(chargingStation, {
    connectorId: context.connectorId,
    connectorStatus: context.connectorStatus,
    debug: context.debug,
    maxValue: connectorMaximumPower / unitDivider,
    measurand: context.meterValue.sampledValue[sampledValuesIndex].measurand,
    minValue: connectorMinimumPower / unitDivider,
    value: convertToFloat(context.meterValue.sampledValue[sampledValuesIndex].value),
  })
  if (chargingStation.getNumberOfPhases() === 3) {
    const connectorMaximumPowerPerPhase = Math.round(
      connectorMaximumAvailablePower / chargingStation.getNumberOfPhases()
    )
    const connectorMinimumPowerPerPhase = Math.round(
      connectorMinimumPower / chargingStation.getNumberOfPhases()
    )
    for (let phase = 1; phase <= chargingStation.getNumberOfPhases(); phase++) {
      const phaseTemplate =
        powerMeasurand.perPhaseTemplates[
          `L${phase.toString()}` as keyof MeasurandPerPhaseSampledValueTemplates
        ]
      if (phaseTemplate != null) {
        const phaseValue = LINE_TO_NEUTRAL_PHASES[phase - 1]
        const phasePowerValue =
          powerMeasurand.values[`L${phase.toString()}` as keyof MeasurandValues]
        context.meterValue.sampledValue.push(
          context.buildVersionedSampledValue(
            phaseTemplate,
            phasePowerValue,
            context.context,
            phaseValue
          )
        )
        const sampledValuesPerPhaseIndex = context.meterValue.sampledValue.length - 1
        validateMeasurandValue(chargingStation, {
          connectorId: context.connectorId,
          connectorStatus: context.connectorStatus,
          debug: context.debug,
          maxValue: connectorMaximumPowerPerPhase / unitDivider,
          measurand: context.meterValue.sampledValue[sampledValuesPerPhaseIndex].measurand,
          minValue: connectorMinimumPowerPerPhase / unitDivider,
          value: convertToFloat(context.meterValue.sampledValue[sampledValuesPerPhaseIndex].value),
        })
      }
    }
  }
}

/**
 * Appends the aggregate and per-phase Current.Import SampledValues with range validation.
 * @param chargingStation - Target charging station.
 * @param context - Shared append context (see {@link MeterValueAppendContext}).
 * @param idle - Whether the connector is idle (no transaction).
 */
const appendCurrentMeasurandValues = (
  chargingStation: ChargingStation,
  context: MeterValueAppendContext,
  idle: boolean
): void => {
  const currentMeasurand = buildCurrentMeasurandValue(
    chargingStation,
    context.connectorId,
    context.evseId,
    context.measurandsKey,
    idle,
    context.snapshot
  )
  if (currentMeasurand?.values.allPhases == null) return
  const connectorMaximumAvailablePower = chargingStation.getConnectorMaximumAvailablePower(
    context.connectorId,
    context.evseId
  )
  const connectorMaximumAmperage =
    chargingStation.stationInfo?.currentOutType === CurrentType.AC
      ? ACElectricUtils.amperagePerPhaseFromPower(
        chargingStation.getNumberOfPhases(),
        connectorMaximumAvailablePower,
        chargingStation.getVoltageOut()
      )
      : DCElectricUtils.amperage(connectorMaximumAvailablePower, chargingStation.getVoltageOut())
  const connectorMinimumAmperage = idle ? 0 : (currentMeasurand.template.minimumValue ?? 0)
  context.meterValue.sampledValue.push(
    context.buildVersionedSampledValue(
      currentMeasurand.template,
      currentMeasurand.values.allPhases,
      context.context
    )
  )
  const sampledValuesIndex = context.meterValue.sampledValue.length - 1
  validateMeasurandValue(chargingStation, {
    connectorId: context.connectorId,
    connectorStatus: context.connectorStatus,
    debug: context.debug,
    maxValue: connectorMaximumAmperage,
    measurand: context.meterValue.sampledValue[sampledValuesIndex].measurand,
    minValue: connectorMinimumAmperage,
    value: convertToFloat(context.meterValue.sampledValue[sampledValuesIndex].value),
  })
  for (
    let phase = 1;
    chargingStation.getNumberOfPhases() === 3 && phase <= chargingStation.getNumberOfPhases();
    phase++
  ) {
    const phaseValue = LINE_PHASES[phase - 1]
    context.meterValue.sampledValue.push(
      context.buildVersionedSampledValue(
        currentMeasurand.perPhaseTemplates[
          phaseValue as keyof MeasurandPerPhaseSampledValueTemplates
        ] ?? currentMeasurand.template,
        currentMeasurand.values[phaseValue as keyof MeasurandPerPhaseSampledValueTemplates],
        context.context,
        phaseValue
      )
    )
    const sampledValuesPerPhaseIndex = context.meterValue.sampledValue.length - 1
    validateMeasurandValue(chargingStation, {
      connectorId: context.connectorId,
      connectorStatus: context.connectorStatus,
      debug: context.debug,
      maxValue: connectorMaximumAmperage,
      measurand: context.meterValue.sampledValue[sampledValuesPerPhaseIndex].measurand,
      minValue: connectorMinimumAmperage,
      phase: context.meterValue.sampledValue[sampledValuesPerPhaseIndex].phase,
      value: convertToFloat(context.meterValue.sampledValue[sampledValuesPerPhaseIndex].value),
    })
  }
}

/**
 * Resolves the energy-interval scalars driving {@link buildEnergyMeasurandValue}
 * and the transaction-energy accumulation window.
 * @param chargingStation - Target charging station.
 * @param options - Interval inputs.
 * @param options.energyElapsedInterval - Physical energy interval for this observation.
 * @param options.energyNominalInterval - Physical energy integration interval in milliseconds.
 * @param options.interval - Meter value sampling interval in milliseconds.
 * @param options.previousEnergyUpdate - Last transaction-energy update timestamp.
 * @param options.timestamp - This sample's timestamp.
 * @param options.transactionBegin - Whether this is the transaction-begin reading.
 * @param options.transactionId - Active transaction identifier, if any.
 * @returns The resolved energy intervals and time scale.
 */
const resolveEnergyBuildIntervals = (
  chargingStation: ChargingStation,
  options: {
    energyElapsedInterval: number | undefined
    energyNominalInterval: number | undefined
    interval: number
    previousEnergyUpdate: Date | undefined
    timestamp: Date
    transactionBegin: boolean
    transactionId: number | string | undefined
  }
): {
  energyInterval: number
  energyNominalInterval: number | undefined
  energyValueTimeScale: number
  transactionEnergyInterval: number
} => {
  const {
    energyElapsedInterval,
    energyNominalInterval,
    interval,
    previousEnergyUpdate,
    timestamp,
    transactionBegin,
    transactionId,
  } = options
  let transactionEnergyInterval: number
  if (transactionBegin) {
    transactionEnergyInterval = 0
  } else if (transactionId != null && previousEnergyUpdate != null) {
    transactionEnergyInterval = Math.max(0, timestamp.getTime() - previousEnergyUpdate.getTime())
  } else {
    transactionEnergyInterval = interval
  }
  const energyInterval =
    !transactionBegin && energyElapsedInterval != null
      ? Math.max(0, energyElapsedInterval)
      : transactionEnergyInterval
  const resolvedEnergyNominalInterval =
    energyNominalInterval ??
    (isOCPP20x(chargingStation.stationInfo?.ocppVersion) && interval > 0 ? interval : undefined)
  const energyValueTimeScale =
    resolvedEnergyNominalInterval != null && resolvedEnergyNominalInterval > 0
      ? energyInterval / resolvedEnergyNominalInterval
      : 1
  return {
    energyInterval,
    energyNominalInterval: resolvedEnergyNominalInterval,
    energyValueTimeScale,
    transactionEnergyInterval,
  }
}

/**
 * Commits the transaction-energy register mutations for a built energy sample:
 * owns-energy accumulation, deferred-register advance and the snapshot register
 * override bump. Mutates `connectorStatus` in place and returns the updated
 * snapshot register override.
 * @param chargingStation - Target charging station.
 * @param options - Register-state inputs.
 * @param options.advanceEnergy - Whether this sample owns energy accumulation.
 * @param options.advanceEnergyDisabled - Whether energy accumulation is explicitly disabled.
 * @param options.commitState - Whether this build commits meter state.
 * @param options.connectorStatus - Connector status mutated in place, if any.
 * @param options.energyValue - Built energy measurand value in Wh.
 * @param options.evseId - Resolved EVSE identifier.
 * @param options.previousEnergyUpdate - Last transaction-energy update timestamp.
 * @param options.snapshot - Whether this is a clock-aligned snapshot build.
 * @param options.snapshotEnergyRegisterWhOverride - Current snapshot register override.
 * @param options.timestamp - This sample's timestamp.
 * @param options.transactionBegin - Whether this is the transaction-begin reading.
 * @param options.transactionEnergyValue - Transaction-energy value carried by this sample.
 * @param options.transactionId - Active transaction identifier, if any.
 * @returns The updated snapshot register override.
 */
const updateEnergyRegisterState = (
  chargingStation: ChargingStation,
  options: {
    advanceEnergy: boolean
    advanceEnergyDisabled: boolean
    commitState: boolean
    connectorStatus: ConnectorStatus | undefined
    energyValue: number
    evseId: number | undefined
    previousEnergyUpdate: Date | undefined
    snapshot: boolean
    snapshotEnergyRegisterWhOverride: number | undefined
    timestamp: Date
    transactionBegin: boolean
    transactionEnergyValue: number
    transactionId: number | string | undefined
  }
): number | undefined => {
  const {
    advanceEnergy,
    advanceEnergyDisabled,
    commitState,
    connectorStatus,
    energyValue,
    evseId,
    previousEnergyUpdate,
    snapshot,
    snapshotEnergyRegisterWhOverride,
    timestamp,
    transactionBegin,
    transactionEnergyValue,
    transactionId,
  } = options
  const ownsEnergy =
    commitState &&
    !transactionBegin &&
    transactionId != null &&
    !advanceEnergyDisabled &&
    (!snapshot || advanceEnergy)
  if (ownsEnergy) {
    updateConnectorEnergyValues(
      chargingStation,
      connectorStatus,
      energyValue,
      evseId,
      transactionEnergyValue,
      timestamp
    )
    if (
      connectorStatus != null &&
      (previousEnergyUpdate == null || timestamp > previousEnergyUpdate)
    ) {
      connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = timestamp
    }
  } else if (
    commitState &&
    advanceEnergyDisabled &&
    connectorStatus?.transactionEnergyActiveImportRegisterLastUpdatedAt?.getTime() !==
      timestamp.getTime() &&
    !transactionBegin &&
    transactionId != null &&
    connectorStatus != null
  ) {
    connectorStatus.transactionEnergyActiveImportRegisterValue =
      Math.max(0, connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) + energyValue
    if (previousEnergyUpdate == null || timestamp > previousEnergyUpdate) {
      connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = timestamp
    }
  }
  if (ownsEnergy && snapshotEnergyRegisterWhOverride != null) {
    return snapshotEnergyRegisterWhOverride + energyValue
  }
  return snapshotEnergyRegisterWhOverride
}

/**
 * Resolves the interval energy Wh emitted for this sample.
 * @param options - Interval-energy inputs.
 * @param options.connectorStatus - Connector status read for the register value, if any.
 * @param options.energyIntervalWhOverride - Authoritative interval energy for this sample.
 * @param options.intervalBaselineKey - Interval baseline key for energy accounting.
 * @param options.transactionEnergyValue - Fallback transaction-energy value.
 * @param options.transactionId - Active transaction identifier, if any.
 * @returns The interval energy in Wh.
 */
const resolveIntervalEnergyValue = (options: {
  connectorStatus: ConnectorStatus | undefined
  energyIntervalWhOverride: number | undefined
  intervalBaselineKey: string
  transactionEnergyValue: number
  transactionId: number | string | undefined
}): number => {
  const {
    connectorStatus,
    energyIntervalWhOverride,
    intervalBaselineKey,
    transactionEnergyValue,
    transactionId,
  } = options
  const intervalBaseline =
    connectorStatus?.transactionEnergyActiveImportIntervalBaselines?.[intervalBaselineKey] ?? 0
  const carriedIntervalEnergy =
    connectorStatus?.transactionEnergyActiveImportIntervalCarry?.[intervalBaselineKey] ?? 0
  return (
    energyIntervalWhOverride ??
    (connectorStatus != null && transactionId != null
      ? Math.max(
        0,
        (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) - intervalBaseline
      ) + carriedIntervalEnergy
      : transactionEnergyValue)
  )
}

/**
 * Pushes the energy-interval SampledValues built from the given templates.
 * @param chargingStation - Target charging station.
 * @param options - Interval-sample inputs.
 * @param options.buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options.connectorId - Connector identifier.
 * @param options.context - MeterValue reading context.
 * @param options.energyWh - Interval energy in Wh.
 * @param options.evseId - Resolved EVSE identifier.
 * @param options.meterValue - MeterValue mutated in place.
 * @param options.meterValue.sampledValue - SampledValues array appended in place.
 * @param options.snapshot - Whether this is a clock-aligned snapshot build.
 * @param options.templates - Templates driving the interval samples.
 */
const pushEnergyIntervalSamples = (
  chargingStation: ChargingStation,
  options: {
    buildVersionedSampledValue: BuildVersionedSampledValue
    connectorId: number
    context: MeterValueContext | undefined
    energyWh: number
    evseId: number | undefined
    meterValue: { sampledValue: SampledValue[] }
    snapshot: boolean
    templates: readonly SampledValueTemplate[]
  }
): void => {
  const {
    buildVersionedSampledValue,
    connectorId,
    context,
    energyWh,
    evseId,
    meterValue,
    snapshot,
    templates,
  } = options
  meterValue.sampledValue.push(
    ...buildEnergyIntervalSampledValues(chargingStation, {
      buildVersionedSampledValue,
      connectorId,
      context,
      energyWh,
      evseId,
      projectDcForLocation: !snapshot,
      templates,
    })
  )
}

/**
 * Appends the energy SampledValues: the interval family or the cumulative
 * register, plus any enabled interval companion for the register branch.
 * @param chargingStation - Target charging station.
 * @param options - Energy-sample inputs.
 * @param options.buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options.connectorId - Connector identifier.
 * @param options.connectorStatus - Connector status read for the register value, if any.
 * @param options.context - MeterValue reading context.
 * @param options.energyMeasurand - Built energy measurand data.
 * @param options.evseId - Resolved EVSE identifier.
 * @param options.intervalEnergyValue - Interval energy in Wh.
 * @param options.measurandsKey - Configuration key for the sampled measurands list.
 * @param options.meterValue - MeterValue mutated in place.
 * @param options.meterValue.sampledValue - SampledValues array appended in place.
 * @param options.snapshot - Whether this is a clock-aligned snapshot build.
 * @param options.snapshotEnergyRegisterWhOverride - Snapshot register override, if any.
 */
const appendEnergySampledValues = (
  chargingStation: ChargingStation,
  options: {
    buildVersionedSampledValue: BuildVersionedSampledValue
    connectorId: number
    connectorStatus: ConnectorStatus | undefined
    context: MeterValueContext | undefined
    energyMeasurand: SingleValueMeasurandData
    evseId: number | undefined
    intervalEnergyValue: number
    measurandsKey: ConfigurationKeyType | undefined
    meterValue: { sampledValue: SampledValue[] }
    snapshot: boolean
    snapshotEnergyRegisterWhOverride: number | undefined
  }
): void => {
  const {
    buildVersionedSampledValue,
    connectorId,
    connectorStatus,
    context,
    energyMeasurand,
    evseId,
    intervalEnergyValue,
    measurandsKey,
    meterValue,
    snapshot,
    snapshotEnergyRegisterWhOverride,
  } = options
  const unitDivider =
    energyMeasurand.template.unit === MeterValueUnit.KILO_WATT_HOUR
      ? Constants.UNIT_DIVIDER_KILO
      : 1
  if (energyMeasurand.template.measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL) {
    const intervalTemplates = resolveEnergyIntervalTemplates(
      chargingStation,
      connectorId,
      evseId,
      context
    )
    pushEnergyIntervalSamples(chargingStation, {
      buildVersionedSampledValue,
      connectorId,
      context,
      energyWh: intervalEnergyValue,
      evseId,
      meterValue,
      snapshot,
      templates: isNotEmptyArray(intervalTemplates)
        ? intervalTemplates
        : [energyMeasurand.template],
    })
  } else {
    const registerEnergyWh = Math.max(
      0,
      snapshotEnergyRegisterWhOverride ??
        (snapshot
          ? (connectorStatus?.energyActiveImportRegisterValue ?? 0)
          : chargingStation.getEnergyActiveImportRegisterByConnectorId(connectorId, false, evseId))
    )
    const energySampledValue = buildVersionedSampledValue(
      energyMeasurand.template,
      roundTo(
        projectSnapshotDcOutputValue(
          chargingStation,
          connectorId,
          evseId,
          energyMeasurand.template.location,
          MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          registerEnergyWh,
          false
        ) / unitDivider,
        2
      ),
      context
    )
    meterValue.sampledValue.push(energySampledValue)
    if (
      resolveEnabledMeasurands(chargingStation, measurandsKey)?.has(
        MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
      ) === true
    ) {
      const intervalEnergyTemplates = resolveEnergyIntervalTemplates(
        chargingStation,
        connectorId,
        evseId,
        context
      )
      pushEnergyIntervalSamples(chargingStation, {
        buildVersionedSampledValue,
        connectorId,
        context,
        energyWh: intervalEnergyValue,
        evseId,
        meterValue,
        snapshot,
        templates: intervalEnergyTemplates,
      })
    }
  }
}

/**
 * Validates the emitted interval energy against the connector power envelope.
 * @param chargingStation - Target charging station.
 * @param options - Validation inputs.
 * @param options.connectorId - Connector identifier.
 * @param options.debug - Enable debug logging for measurand validation.
 * @param options.energyInterval - Energy interval used for validation.
 * @param options.energyMeasurand - Built energy measurand data.
 * @param options.energyNominalInterval - Physical energy integration interval in milliseconds.
 * @param options.evseId - Resolved EVSE identifier.
 * @param options.interval - Meter value sampling interval in milliseconds.
 * @param options.intervalEnergyValue - Interval energy in Wh being validated.
 * @param options.pendingIntervalEnergy - Pending interval energy in Wh, captured before the register commit.
 */
const validateEnergySampledValue = (
  chargingStation: ChargingStation,
  options: {
    connectorId: number
    debug: boolean
    energyInterval: number
    energyMeasurand: SingleValueMeasurandData
    energyNominalInterval: number | undefined
    evseId: number | undefined
    interval: number
    intervalEnergyValue: number
    pendingIntervalEnergy: number
  }
): void => {
  const {
    connectorId,
    debug,
    energyInterval,
    energyMeasurand,
    energyNominalInterval,
    evseId,
    interval,
    intervalEnergyValue,
    pendingIntervalEnergy,
  } = options
  const connectorMaximumAvailablePower = chargingStation.getConnectorMaximumAvailablePower(
    connectorId,
    evseId
  )
  const validationInterval =
    pendingIntervalEnergy > 0 ? (energyNominalInterval ?? interval) : energyInterval
  const validationTimeScale =
    energyNominalInterval != null && energyNominalInterval > 0
      ? validationInterval / energyNominalInterval
      : 1
  const unitDivider =
    energyMeasurand.template.unit === MeterValueUnit.KILO_WATT_HOUR
      ? Constants.UNIT_DIVIDER_KILO
      : 1
  const connectorMaximumEnergyRounded = roundTo(
    (connectorMaximumAvailablePower * validationInterval) / Constants.MS_PER_HOUR,
    2
  )
  const connectorMinimumEnergyRounded = roundTo(
    (energyMeasurand.template.minimumValue ?? 0) * unitDivider * validationTimeScale,
    2
  )
  validateMeasurandValue(chargingStation, {
    connectorId,
    debug,
    interval: energyInterval,
    maxValue: connectorMaximumEnergyRounded,
    measurand:
      energyMeasurand.template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
    minValue: connectorMinimumEnergyRounded,
    value: intervalEnergyValue,
  })
}

/**
 * Records the transaction interval emission when an interval sample was emitted.
 * @param chargingStation - Target charging station.
 * @param connectorStatus - Connector status to record on, if any.
 * @param meterValue - MeterValue carrying the emitted interval sample.
 * @param meterValue.sampledValue - SampledValues carrying the emitted interval sample.
 * @param meterValue.timestamp - Sample timestamp.
 * @param intervalBaselineKey - Interval baseline key for energy accounting.
 * @param emittedIntervalEnergyWh - Emitted interval energy in Wh, if any.
 * @param evseId - Resolved EVSE identifier.
 */
const recordIntervalEmission = (
  chargingStation: ChargingStation,
  connectorStatus: ConnectorStatus | undefined,
  meterValue: { sampledValue: SampledValue[]; timestamp: Date },
  intervalBaselineKey: string,
  emittedIntervalEnergyWh: number | undefined,
  evseId: number | undefined
): void => {
  if (
    connectorStatus == null ||
    emittedIntervalEnergyWh == null ||
    !meterValue.sampledValue.some(
      sample => sample.measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
    )
  ) {
    return
  }
  recordTransactionIntervalEmission(
    connectorStatus,
    meterValue,
    intervalBaselineKey,
    emittedIntervalEnergyWh,
    chargingStation.getNumberOfPhases(),
    resolveInletToOutputEfficiency(
      chargingStation.stationInfo?.currentOutType,
      chargingStation.stationInfo?.conversionEfficiency,
      evseId
    )
  )
}

/**
 * Orchestrates the energy measurand for a built sample: transaction-energy
 * value, register-state commit, interval-energy resolution, sampled-value
 * emission and range validation. Returns the emitted interval energy and the
 * updated snapshot register override consumed by the caller.
 * @param chargingStation - Target charging station.
 * @param context - Shared append context (see {@link MeterValueAppendContext}).
 * @param options - Energy processing inputs.
 * @param options.commitState - Whether this build commits meter state.
 * @param options.energyInterval - Energy interval for this sample.
 * @param options.energyMeasurand - Built energy measurand data.
 * @param options.energyNominalInterval - Physical energy integration interval in milliseconds.
 * @param options.identity - Resolved meter-value identity.
 * @param options.interval - Meter value sampling interval in milliseconds.
 * @param options.intervalBaselineKey - Interval baseline key for energy accounting.
 * @param options.previousEnergyUpdate - Last transaction-energy update timestamp.
 * @param options.snapshotEnergyRegisterWhOverride - Current snapshot register override.
 * @param options.timestamp - This sample's timestamp.
 * @param options.transactionBegin - Whether this is the transaction-begin reading.
 * @param options.transactionEnergyInterval - Transaction-energy accumulation window.
 * @returns The emitted interval energy and updated snapshot register override.
 */
const processEnergyMeasurand = (
  chargingStation: ChargingStation,
  context: MeterValueAppendContext,
  options: {
    commitState: boolean
    energyInterval: number
    energyMeasurand: SingleValueMeasurandData
    energyNominalInterval: number | undefined
    identity: ResolvedMeterValueIdentity
    interval: number
    intervalBaselineKey: string
    previousEnergyUpdate: Date | undefined
    snapshotEnergyRegisterWhOverride: number | undefined
    timestamp: Date
    transactionBegin: boolean
    transactionEnergyInterval: number
  }
): {
  emittedIntervalEnergyWh: number | undefined
  snapshotEnergyRegisterWhOverride: number | undefined
} => {
  const {
    commitState,
    energyInterval,
    energyMeasurand,
    energyNominalInterval,
    identity,
    interval,
    intervalBaselineKey,
    previousEnergyUpdate,
    snapshotEnergyRegisterWhOverride,
    timestamp,
    transactionBegin,
    transactionEnergyInterval,
  } = options
  const transactionEnergyValue =
    identity.energyElapsedInterval != null && energyInterval > 0
      ? roundTo(energyMeasurand.value * Math.min(1, transactionEnergyInterval / energyInterval), 2)
      : energyMeasurand.value
  // Pending interval energy must be captured before the register commit below:
  // the validation bound keys off the pre-commit pending energy.
  const transactionEnergyBeforeBuild =
    context.connectorStatus?.transactionEnergyActiveImportRegisterValue ?? 0
  const intervalBaseline =
    context.connectorStatus?.transactionEnergyActiveImportIntervalBaselines?.[
      intervalBaselineKey
    ] ?? 0
  const carriedIntervalEnergy =
    context.connectorStatus?.transactionEnergyActiveImportIntervalCarry?.[intervalBaselineKey] ?? 0
  const pendingIntervalEnergy =
    Math.max(0, transactionEnergyBeforeBuild - intervalBaseline) + carriedIntervalEnergy
  // Aligned snapshots may own accumulation when periodic TxUpdated samples
  // do not include the cumulative energy register.
  const updatedSnapshotEnergyRegisterWhOverride = updateEnergyRegisterState(chargingStation, {
    advanceEnergy: identity.advanceEnergy === true,
    advanceEnergyDisabled: identity.advanceEnergy === false,
    commitState,
    connectorStatus: context.connectorStatus,
    energyValue: energyMeasurand.value,
    evseId: context.evseId,
    previousEnergyUpdate,
    snapshot: context.snapshot,
    snapshotEnergyRegisterWhOverride,
    timestamp,
    transactionBegin,
    transactionEnergyValue,
    transactionId: identity.transactionId,
  })
  const intervalEnergyValue = resolveIntervalEnergyValue({
    connectorStatus: context.connectorStatus,
    energyIntervalWhOverride: identity.energyIntervalWhOverride,
    intervalBaselineKey,
    transactionEnergyValue,
    transactionId: identity.transactionId,
  })
  appendEnergySampledValues(chargingStation, {
    buildVersionedSampledValue: context.buildVersionedSampledValue,
    connectorId: context.connectorId,
    connectorStatus: context.connectorStatus,
    context: context.context,
    energyMeasurand,
    evseId: context.evseId,
    intervalEnergyValue,
    measurandsKey: context.measurandsKey,
    meterValue: context.meterValue,
    snapshot: context.snapshot,
    snapshotEnergyRegisterWhOverride: updatedSnapshotEnergyRegisterWhOverride,
  })
  const emittedIntervalEnergyWh =
    commitState && identity.transactionId != null && identity.deferEnergyInterval !== true
      ? intervalEnergyValue
      : undefined
  validateEnergySampledValue(chargingStation, {
    connectorId: context.connectorId,
    debug: context.debug,
    energyInterval,
    energyMeasurand,
    energyNominalInterval,
    evseId: context.evseId,
    interval,
    intervalEnergyValue,
    pendingIntervalEnergy,
  })
  return {
    emittedIntervalEnergyWh,
    snapshotEnergyRegisterWhOverride: updatedSnapshotEnergyRegisterWhOverride,
  }
}

const buildIdentifiedMeterValue = (
  chargingStation: ChargingStation,
  identity: ResolvedMeterValueIdentity,
  interval: number,
  measurandsKey: ConfigurationKeyType | undefined,
  context: MeterValueContext | undefined,
  debug: boolean,
  signReadingsComponent: OCPP20ComponentName
): MeterValue => {
  const {
    buildUnsignedVersionedSampledValue,
    buildVersionedSampledValue: buildConfiguredVersionedSampledValue,
    connectorId,
    evseId,
    signingConfig,
    signingState,
  } = createVersionedSampledValueDispatcher(
    chargingStation,
    identity,
    context,
    signReadingsComponent
  )
  const snapshot = identity.snapshot === true
  const commitState = identity.commitState !== false
  const suppressSigning = identity.suppressSigning === true
  const buildSignedVersionedSampledValue = suppressSigning
    ? buildUnsignedVersionedSampledValue
    : buildConfiguredVersionedSampledValue
  // Coherent MeterValues strategy gate. Placed AFTER the versioned dispatcher
  // is available (so the coherent path can emit versioned SampledValues) and
  // BEFORE the random/fixed measurand generation runs. When coherent mode
  // is not active for this station or no session exists for the transaction,
  // this is a no-op and the random/fixed code path is unchanged.
  const coherentSession =
    identity.transactionId != null
      ? chargingStation.getCoherentSession(identity.transactionId)
      : undefined
  const registerValuesWithoutPhases = isOCPP20FlagEnabled(
    chargingStation,
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20OptionalVariableName.RegisterValuesWithoutPhases
  )
  if (snapshot && identity.sampledValueBaseline != null) {
    return buildClockAlignedBaselineMeterValue(chargingStation, {
      baseline: identity.sampledValueBaseline,
      buildSignedVersionedSampledValue,
      connectorId,
      context,
      evseId,
      identity,
      measurandsKey,
      registerValuesWithoutPhases,
      signingConfig,
    })
  }
  const connectorStatus = chargingStation.getConnectorStatus(connectorId, evseId)
  const transactionBegin = context === MeterValueContext.TRANSACTION_BEGIN
  const intervalBaselineKey = isOCPP20x(chargingStation.stationInfo?.ocppVersion)
    ? (measurandsKey ?? 'default')
    : 'default'
  if (isCoherentModeActive(coherentSession)) {
    return buildCoherentModeMeterValue(chargingStation, {
      buildSignedVersionedSampledValue,
      commitState,
      connectorStatus,
      context,
      evseId,
      identity,
      interval,
      intervalBaselineKey,
      measurandsKey,
      registerValuesWithoutPhases,
      session: coherentSession,
      signingConfig,
      signingState,
      snapshot,
      suppressSigning,
      transactionBegin,
    })
  }
  const buildVersionedSampledValue = snapshot
    ? buildUnsignedVersionedSampledValue
    : buildSignedVersionedSampledValue
  const meterValue: { sampledValue: SampledValue[]; timestamp: Date } = buildEmptyMeterValue()
  if (identity.timestamp != null) meterValue.timestamp = identity.timestamp
  if (signingConfig != null) {
    signingConfig.timestamp = meterValue.timestamp
  }
  const appendContext: MeterValueAppendContext = {
    buildVersionedSampledValue,
    connectorId,
    connectorStatus,
    context,
    debug,
    evseId,
    measurandsKey,
    meterValue,
    snapshot,
  }
  // SoC only has transaction semantics in the simulator. An idle connector
  // has no EV state to report.
  appendSocSampledValue(chargingStation, appendContext, identity.transactionId)
  appendVoltageMeasurandValues(chargingStation, appendContext)
  const idle = identity.transactionId == null
  appendPowerMeasurandValues(chargingStation, appendContext, idle)
  appendCurrentMeasurandValues(chargingStation, appendContext, idle)
  // Energy.Active.Import.Register measurand (default)
  const previousEnergyUpdate =
    connectorStatus?.transactionEnergyActiveImportRegisterLastUpdatedAt ??
    connectorStatus?.transactionStart
  const { energyInterval, energyNominalInterval, energyValueTimeScale, transactionEnergyInterval } =
    resolveEnergyBuildIntervals(chargingStation, {
      energyElapsedInterval: identity.energyElapsedInterval,
      energyNominalInterval: identity.energyNominalInterval,
      interval,
      previousEnergyUpdate,
      timestamp: meterValue.timestamp,
      transactionBegin,
      transactionId: identity.transactionId,
    })
  const energyMeasurand = buildEnergyMeasurandValue(chargingStation, {
    allowPhaseFallback: true,
    connectorId,
    connectorLocalFallback: snapshot,
    evseId,
    interval: energyInterval,
    measurandsKey,
    snapshotOnly: transactionBegin || (snapshot && identity.advanceEnergy == null),
    timeScale: energyValueTimeScale,
  })
  let snapshotEnergyRegisterWhOverride = identity.energyRegisterWhOverride
  let emittedIntervalEnergyWh: number | undefined
  if (energyMeasurand != null) {
    const energyResult = processEnergyMeasurand(chargingStation, appendContext, {
      commitState,
      energyInterval,
      energyMeasurand,
      energyNominalInterval,
      identity,
      interval,
      intervalBaselineKey,
      previousEnergyUpdate,
      snapshotEnergyRegisterWhOverride,
      timestamp: meterValue.timestamp,
      transactionBegin,
      transactionEnergyInterval,
    })
    emittedIntervalEnergyWh = energyResult.emittedIntervalEnergyWh
    snapshotEnergyRegisterWhOverride = energyResult.snapshotEnergyRegisterWhOverride
  }
  // Snapshot builds re-project the full configured template identity set
  // (location/unit/context/format families, fixed-value measurands,
  // RegisterValuesWithoutPhases) from the base samples above, which only serve
  // as the value source. The second pass is intentional (per-identity/phase
  // coherence), not redundant computation.
  if (snapshot) {
    meterValue.sampledValue = expandClockAlignedSnapshotSamples(chargingStation, {
      baseline: meterValue.sampledValue.map(toSnapshotBaselineSample),
      buildVersionedSampledValue: buildSignedVersionedSampledValue,
      connectorId,
      context,
      energyRegisterWhOverride: snapshotEnergyRegisterWhOverride,
      evseId,
      idle,
      measurandsKey,
      registerValuesWithoutPhases,
      transactional: identity.transactionId != null,
    })
  }
  recordIntervalEmission(
    chargingStation,
    connectorStatus,
    meterValue,
    intervalBaselineKey,
    emittedIntervalEnergyWh,
    evseId
  )
  // Transactional snapshots defer this flag until their request is delivered.
  // Other transactional builds preserve the existing eager-commit behavior.
  markPublicKeySentInTransaction(
    connectorStatus,
    signingState,
    snapshot,
    suppressSigning,
    identity.transactionId
  )
  commitTransactionBeginEnergyTimestamp(
    connectorStatus,
    commitState,
    transactionBegin,
    meterValue.timestamp
  )
  return meterValue as MeterValue
}

const checkMeasurandPowerDivider = (
  chargingStation: ChargingStation,
  measurandType: MeterValueMeasurand | undefined
): void => {
  if (chargingStation.powerDivider == null) {
    const errorMsg = `MeterValues measurand ${
      measurandType ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
    }: powerDivider is undefined`
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.checkMeasurandPowerDivider: ${errorMsg}`
    )
    throw new OCPPError(ErrorType.INTERNAL_ERROR, errorMsg, RequestCommand.METER_VALUES)
  } else if (chargingStation.powerDivider <= 0) {
    const errorMsg = `MeterValues measurand ${
      measurandType ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
    }: powerDivider has a value of zero or less ${chargingStation.powerDivider.toString()}`
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.checkMeasurandPowerDivider: ${errorMsg}`
    )
    throw new OCPPError(ErrorType.INTERNAL_ERROR, errorMsg, RequestCommand.METER_VALUES)
  }
}

const getLimitFromSampledValueTemplateCustomValue = (
  value: string | undefined,
  maxLimit: number,
  minLimit: number,
  options?: {
    fallbackValue?: number
    limitationEnabled?: boolean
    unitMultiplier?: number
  }
): number => {
  options = {
    fallbackValue: 0,
    limitationEnabled: false,
    unitMultiplier: 1,
    ...options,
  }
  // Number.parseFloat preserved: NaN sentinel drives the POSITIVE_INFINITY fallback below;
  // convertToFloat throws on NaN and would break the fallback branch.
  const parsedValue = Number.parseFloat(value ?? '')
  if (options.limitationEnabled) {
    return max(
      min(
        (!Number.isNaN(parsedValue) ? parsedValue : Number.POSITIVE_INFINITY) *
          (options.unitMultiplier ?? 1),
        maxLimit
      ),
      minLimit
    )
  }
  return (
    (!Number.isNaN(parsedValue) ? parsedValue : (options.fallbackValue ?? 0)) *
    (options.unitMultiplier ?? 1)
  )
}

const isMeasurandSupported = (measurand: MeterValueMeasurand): boolean => {
  const supportedMeasurands = OCPPConstants.OCPP_MEASURANDS_SUPPORTED as readonly string[]
  return supportedMeasurands.includes(measurand)
}

const resolveSampledValueTemplates = (
  chargingStation: ChargingStation,
  connectorId: number,
  evseId: number | undefined,
  connectorLocalFallback: boolean
): SampledValueTemplate[] | undefined => {
  if (evseId == null) {
    return chargingStation.getConnectorStatus(connectorId)?.MeterValues
  }
  const evseStatus = chargingStation.getEvseStatus(evseId)
  if (evseStatus == null) {
    return undefined
  }
  if (isNotEmptyArray(evseStatus.MeterValues)) {
    return evseStatus.MeterValues
  }
  if (connectorLocalFallback) {
    return chargingStation.getConnectorStatus(connectorId, evseId)?.MeterValues
  }
  const connectorTemplates: SampledValueTemplate[] = []
  for (const connectorStatus of evseStatus.connectors.values()) {
    if (isNotEmptyArray(connectorStatus.MeterValues)) {
      connectorTemplates.push(...connectorStatus.MeterValues)
    }
  }
  return isNotEmptyArray(connectorTemplates) ? connectorTemplates : undefined
}

const matchesSampledValueTemplate = (
  template: SampledValueTemplate,
  chargingStation: ChargingStation,
  measurand: MeterValueMeasurand,
  measurandsKey: ConfigurationKeyType,
  phase: MeterValuePhase | undefined
): boolean => {
  if (measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) {
    return template.measurand == null || template.measurand === measurand
  }
  const matchesPhase = phase != null ? template.phase === phase : template.phase == null
  return (
    matchesPhase &&
    template.measurand === measurand &&
    getConfigurationKey(chargingStation, measurandsKey)?.value?.includes(measurand) === true
  )
}

const findMatchingSampledValueTemplate = (
  sampledValueTemplates: SampledValueTemplate[] | undefined,
  chargingStation: ChargingStation,
  connectorId: number,
  measurand: MeterValueMeasurand,
  measurandsKey: ConfigurationKeyType,
  phase: MeterValuePhase | undefined,
  onPhaseStr: string
): SampledValueTemplate | undefined => {
  if (!isNotEmptyArray(sampledValueTemplates)) {
    return undefined
  }
  for (const template of sampledValueTemplates) {
    const templateMeasurand =
      template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
    if (!isMeasurandSupported(templateMeasurand)) {
      logger.warn(
        `${chargingStation.logPrefix()} ${moduleName}.getSampledValueTemplate: Unsupported MeterValues measurand '${measurand}' ${onPhaseStr}in template on connector id ${connectorId.toString()}`
      )
      continue
    }
    if (matchesSampledValueTemplate(template, chargingStation, measurand, measurandsKey, phase)) {
      return template
    }
  }
  return undefined
}

/**
 * Retrieves the sampled value template matching the given measurand and phase from configuration.
 * @param chargingStation - Target charging station
 * @param connectorId - Connector ID to look up templates for
 * @param measurandsKey - Configuration key containing the list of sampled measurands
 * @param measurand - Meter value measurand to match
 * @param evseId - Optional EVSE ID for OCPP 2.0.1 template lookup
 * @param phase - Optional phase to match in the template
 * @param connectorLocalFallback - Use only the identified connector when EVSE templates are empty.
 * @returns Matching sampled value template, or undefined if not found
 */
export const getSampledValueTemplate = (
  chargingStation: ChargingStation,
  connectorId: number,
  measurandsKey: ConfigurationKeyType = StandardParametersKey.MeterValuesSampledData,
  measurand: MeterValueMeasurand = MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
  evseId?: number,
  phase?: MeterValuePhase,
  connectorLocalFallback = false
): SampledValueTemplate | undefined => {
  const onPhaseStr = phase != null ? `on phase ${phase} ` : ''
  if (!isMeasurandSupported(measurand)) {
    logger.warn(
      `${chargingStation.logPrefix()} ${moduleName}.getSampledValueTemplate: Trying to get unsupported MeterValues measurand '${measurand}' ${onPhaseStr}in template on connector id ${connectorId.toString()}`
    )
    return
  }
  if (
    measurand !== MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER &&
    getConfigurationKey(chargingStation, measurandsKey)?.value?.includes(measurand) === false
  ) {
    logger.debug(
      `${chargingStation.logPrefix()} ${moduleName}.getSampledValueTemplate: Trying to get MeterValues measurand '${measurand}' ${onPhaseStr}in template on connector id ${connectorId.toString()} not found in sampled data OCPP parameter`
    )
    return
  }
  const sampledValueTemplates = resolveSampledValueTemplates(
    chargingStation,
    connectorId,
    evseId,
    connectorLocalFallback
  )
  const matchingTemplate = findMatchingSampledValueTemplate(
    sampledValueTemplates,
    chargingStation,
    connectorId,
    measurand,
    measurandsKey,
    phase,
    onPhaseStr
  )
  if (matchingTemplate != null) {
    return matchingTemplate
  }
  if (measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) {
    const errorMsg = `Missing MeterValues for default measurand '${measurand}' in template on connector id ${connectorId.toString()}`
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.getSampledValueTemplate: ${errorMsg}`
    )
    throw new BaseError(errorMsg)
  }
  logger.debug(
    `${chargingStation.logPrefix()} ${moduleName}.getSampledValueTemplate: No MeterValues for measurand '${measurand}' ${onPhaseStr}in template on connector id ${connectorId.toString()}`
  )
}

/**
 * Resolves the common sampled value fields from a template and optional overrides.
 * @param sampledValueTemplate - Template containing measurement configuration and metadata
 * @param value - The measured numeric value to be included in the sampled value
 * @param context - Optional context specifying when the measurement was taken (e.g., Sample.Periodic)
 * @param phase - Optional phase information for multi-phase electrical measurements
 * @returns An object containing the resolved sampled value fields
 */
export const resolveSampledValueFields = (
  sampledValueTemplate: SampledValueTemplate,
  value: number,
  context?: MeterValueContext,
  phase?: MeterValuePhase
): SampledValueFields => {
  const sampledValueMeasurand =
    sampledValueTemplate.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
  return {
    context: context ?? sampledValueTemplate.context ?? MeterValueContext.SAMPLE_PERIODIC,
    location: sampledValueTemplate.location ?? getMeasurandDefaultLocation(sampledValueMeasurand),
    measurand: sampledValueMeasurand,
    phase: phase ?? sampledValueTemplate.phase,
    unit: sampledValueTemplate.unit ?? getMeasurandDefaultUnit(sampledValueMeasurand),
    value,
  }
}

const isElectricalMeasurand = (measurand: MeterValueMeasurand): boolean =>
  measurand.startsWith('Current.') ||
  measurand.startsWith('Energy.') ||
  measurand.startsWith('Power.') ||
  measurand === MeterValueMeasurand.FREQUENCY ||
  measurand === MeterValueMeasurand.VOLTAGE

const getMeasurandDefaultLocation = (
  measurandType: MeterValueMeasurand
): MeterValueLocation | undefined => {
  switch (measurandType) {
    case MeterValueMeasurand.CURRENT_EXPORT:
    case MeterValueMeasurand.CURRENT_IMPORT:
    case MeterValueMeasurand.CURRENT_OFFERED:
      return MeterValueLocation.OUTLET

    case MeterValueMeasurand.ENERGY_ACTIVE_EXPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_ACTIVE_EXPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_ACTIVE_NET:
    case MeterValueMeasurand.ENERGY_APPARENT_EXPORT:
    case MeterValueMeasurand.ENERGY_APPARENT_IMPORT:
    case MeterValueMeasurand.ENERGY_APPARENT_NET:
    case MeterValueMeasurand.ENERGY_REACTIVE_EXPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_REACTIVE_EXPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_REACTIVE_IMPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_REACTIVE_IMPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_REACTIVE_NET:
      return MeterValueLocation.OUTLET

    case MeterValueMeasurand.FAN_RPM:
      return MeterValueLocation.BODY

    case MeterValueMeasurand.FREQUENCY:
      return MeterValueLocation.OUTLET

    case MeterValueMeasurand.POWER_ACTIVE_EXPORT:
    case MeterValueMeasurand.POWER_ACTIVE_IMPORT:
    case MeterValueMeasurand.POWER_FACTOR:
    case MeterValueMeasurand.POWER_OFFERED:
    case MeterValueMeasurand.POWER_REACTIVE_EXPORT:
    case MeterValueMeasurand.POWER_REACTIVE_IMPORT:
      return MeterValueLocation.OUTLET

    case MeterValueMeasurand.STATE_OF_CHARGE:
      return MeterValueLocation.EV

    case MeterValueMeasurand.TEMPERATURE:
      return MeterValueLocation.OUTLET

    case MeterValueMeasurand.VOLTAGE:
      return MeterValueLocation.OUTLET

    default:
      return undefined
  }
}

const getMeasurandDefaultUnit = (
  measurandType: MeterValueMeasurand
): MeterValueUnit | undefined => {
  switch (measurandType) {
    case MeterValueMeasurand.CURRENT_EXPORT:
    case MeterValueMeasurand.CURRENT_IMPORT:
    case MeterValueMeasurand.CURRENT_OFFERED:
      return MeterValueUnit.AMP

    case MeterValueMeasurand.ENERGY_ACTIVE_EXPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_ACTIVE_EXPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_ACTIVE_NET:
    case MeterValueMeasurand.ENERGY_APPARENT_EXPORT:
    case MeterValueMeasurand.ENERGY_APPARENT_IMPORT:
    case MeterValueMeasurand.ENERGY_APPARENT_NET:
      return MeterValueUnit.WATT_HOUR

    case MeterValueMeasurand.ENERGY_REACTIVE_EXPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_REACTIVE_EXPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_REACTIVE_IMPORT_INTERVAL:
    case MeterValueMeasurand.ENERGY_REACTIVE_IMPORT_REGISTER:
    case MeterValueMeasurand.ENERGY_REACTIVE_NET:
      return MeterValueUnit.VAR_HOUR

    case MeterValueMeasurand.FAN_RPM:
      return MeterValueUnit.REVOLUTIONS_PER_MINUTE

    case MeterValueMeasurand.FREQUENCY:
      return MeterValueUnit.HERTZ

    case MeterValueMeasurand.POWER_ACTIVE_EXPORT:
    case MeterValueMeasurand.POWER_ACTIVE_IMPORT:
    case MeterValueMeasurand.POWER_OFFERED:
      return MeterValueUnit.WATT

    case MeterValueMeasurand.POWER_FACTOR:
      return undefined

    case MeterValueMeasurand.POWER_REACTIVE_EXPORT:
    case MeterValueMeasurand.POWER_REACTIVE_IMPORT:
      return MeterValueUnit.VAR

    case MeterValueMeasurand.STATE_OF_CHARGE:
      return MeterValueUnit.PERCENT

    case MeterValueMeasurand.TEMPERATURE:
      return MeterValueUnit.TEMP_CELSIUS

    case MeterValueMeasurand.VOLTAGE:
      return MeterValueUnit.VOLT

    default:
      return undefined
  }
}

/**
 * Creates a Map of compiled OCPP payload validators from configurations.
 * Reduces code duplication across OCPP services.
 * @param configs - Array of tuples containing command and validator configuration
 * @param options - Factory options including OCPP version, schema directory, etc.
 * @param options.ocppVersion - The OCPP version for schema validation
 * @param options.schemaDir - Directory path containing JSON schemas
 * @param options.moduleName - Name of the module for logging
 * @param options.methodName - Name of the method for logging
 * @param ajvInstance - Configured Ajv instance for validation
 * @returns Map of commands to their compiled validation functions
 */
export function createPayloadValidatorMap<Command extends JsonType> (
  configs: [Command, { schemaPath: string }][],
  options: {
    methodName: string
    moduleName: string
    ocppVersion: OCPPVersion
    schemaDir: string
  },
  ajvInstance: Ajv
): Map<Command, ValidateFunction<JsonType>> {
  return new Map<Command, ValidateFunction<JsonType>>(
    configs.map(([command, config]) => {
      const fullSchemaPath = `${options.schemaDir}/${config.schemaPath}`
      const schema = parseJsonSchemaFile<JsonType>(
        fullSchemaPath,
        options.ocppVersion,
        options.moduleName,
        options.methodName
      )
      return [command, ajvInstance.compile(schema)]
    })
  )
}

/**
 * @param chargingStation - Target charging station
 * @param ocppCommand - OCPP command triggering the validation
 * @param connectorId - Connector ID to validate
 * @returns Whether the connector ID is valid (>= 0)
 */
export function isConnectorIdValid (
  chargingStation: ChargingStation,
  ocppCommand: IncomingRequestCommand,
  connectorId: number
): boolean {
  if (connectorId < 0) {
    logger.error(
      `${chargingStation.logPrefix()} ${moduleName}.isConnectorIdValid: ${ocppCommand} incoming request received with invalid connector id ${connectorId.toString()}`
    )
    return false
  }
  return true
}

/**
 * @param chargingStation - Target charging station
 * @param command - Incoming request command to check
 * @returns Whether the command is supported by the station configuration
 */
export function isIncomingRequestCommandSupported (
  chargingStation: ChargingStation,
  command: IncomingRequestCommand
): boolean {
  const isIncomingRequestCommand =
    Object.values<IncomingRequestCommand>(IncomingRequestCommand).includes(command)
  if (
    isIncomingRequestCommand &&
    chargingStation.stationInfo?.commandsSupport?.incomingCommands == null
  ) {
    return true
  } else if (
    isIncomingRequestCommand &&
    chargingStation.stationInfo?.commandsSupport?.incomingCommands[command] != null
  ) {
    return chargingStation.stationInfo.commandsSupport.incomingCommands[command]
  }
  logger.warn(
    `${chargingStation.logPrefix()} ${moduleName}.isIncomingRequestCommandSupported: Unknown incoming OCPP command '${command}'`
  )
  return false
}

/**
 * @param chargingStation - Target charging station
 * @param messageTrigger - Message trigger to check
 * @returns Whether the trigger is supported by the station configuration
 */
export function isMessageTriggerSupported (
  chargingStation: ChargingStation,
  messageTrigger: MessageTrigger
): boolean {
  const isMessageTrigger = (Object.values(MessageTrigger) as MessageTrigger[]).includes(
    messageTrigger
  )
  if (isMessageTrigger && chargingStation.stationInfo?.messageTriggerSupport == null) {
    return true
  } else if (
    isMessageTrigger &&
    chargingStation.stationInfo?.messageTriggerSupport?.[messageTrigger] != null
  ) {
    return chargingStation.stationInfo.messageTriggerSupport[messageTrigger]
  }
  logger.warn(
    `${chargingStation.logPrefix()} ${moduleName}.isMessageTriggerSupported: Unknown incoming OCPP message trigger '${messageTrigger}'`
  )
  return false
}

/**
 * @param chargingStation - Target charging station
 * @param command - Outgoing request command to check
 * @returns Whether the command is supported by the station configuration
 */
export function isRequestCommandSupported (
  chargingStation: ChargingStation,
  command: RequestCommand
): boolean {
  const isRequestCommand = Object.values<RequestCommand>(RequestCommand).includes(command)
  if (isRequestCommand && chargingStation.stationInfo?.commandsSupport?.outgoingCommands == null) {
    return true
  } else if (
    isRequestCommand &&
    chargingStation.stationInfo?.commandsSupport?.outgoingCommands?.[command] != null
  ) {
    return chargingStation.stationInfo.commandsSupport.outgoingCommands[command]
  }
  logger.error(
    `${chargingStation.logPrefix()} ${moduleName}.isRequestCommandSupported: Unknown outgoing OCPP command '${command}'`
  )
  return false
}

const PayloadValidatorConfig = (schemaPath: string) =>
  ({
    schemaPath,
  }) as const

/**
 * Maps schema name tuples to payload validator config tuples with the given suffix.
 * @param schemaNames - Array of `[command, schemaBase]` tuples
 * @param schemaSuffix - File suffix appended to each schema base (e.g. `Request.json`)
 * @returns Array of `[command, config]` tuples for payload validator map construction
 */
export function createPayloadConfigs<Command> (
  schemaNames: readonly [Command, string][],
  schemaSuffix: string
): [Command, { schemaPath: string }][] {
  return schemaNames.map(([command, schemaBase]) => [
    command,
    PayloadValidatorConfig(`${schemaBase}${schemaSuffix}`),
  ])
}

/**
 * Options for payload validator creation.
 * @param ocppVersion - The OCPP version
 * @param schemaDir - Directory containing JSON schemas
 * @param moduleName - Name of the OCPP module
 * @param methodName - Name of the method/command
 * @returns Options object for payload validator creation
 */
export const PayloadValidatorOptions = (
  ocppVersion: OCPPVersion,
  schemaDir: string,
  moduleName: string,
  methodName: string
) =>
  ({
    methodName,
    moduleName,
    ocppVersion,
    schemaDir,
  }) as const

/**
 * Parses and loads a JSON schema file for OCPP payload validation.
 * Handles file reading and JSON parsing for schema validation.
 * @param relativePath - Path to the schema file relative to the assets directory
 * @param ocppVersion - The OCPP version for error logging context
 * @param moduleName - Optional module name for error logging
 * @param methodName - Optional method name for error logging
 * @returns Parsed JSON schema object
 * @throws {NodeJS.ErrnoException | SyntaxError} If the schema file cannot be read (ErrnoException) or the JSON is invalid (SyntaxError)
 */
function parseJsonSchemaFile<T extends JsonType> (
  relativePath: string,
  ocppVersion: OCPPVersion,
  moduleName?: string,
  methodName?: string
): JSONSchemaType<T> {
  const schemaPath = getAssetFilePath(relativePath)
  try {
    return JSON.parse(readFileSync(schemaPath, 'utf8')) as JSONSchemaType<T>
  } catch (error) {
    handleFileException(
      schemaPath,
      FileType.JsonSchema,
      error as NodeJS.ErrnoException,
      ocppServiceUtilsLogPrefix(ocppVersion, moduleName, methodName)
    )
    // handleFileException throws by default; this satisfies the compiler
    throw error
  }
}

const ocppServiceUtilsLogPrefix = (
  ocppVersion: OCPPVersion,
  moduleName?: string,
  methodName?: string
): string => {
  const logMsg =
    isNotEmptyString(moduleName) && isNotEmptyString(methodName)
      ? ` OCPP ${ocppVersion} | ${moduleName}.${methodName}:`
      : ` OCPP ${ocppVersion} |`
  return logPrefix(logMsg)
}
