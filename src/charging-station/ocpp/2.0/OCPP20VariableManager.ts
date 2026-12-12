import { millisecondsToSeconds, secondsToMilliseconds } from 'date-fns'

import { BaseError } from '../../../exception/index.js'
import {
  AttributeEnumType,
  type ComponentType,
  DataEnumType,
  GetVariableStatusEnumType,
  OCPP20ComponentName,
  type OCPP20GetVariableDataType,
  type OCPP20GetVariableResultType,
  OCPP20OptionalVariableName,
  OCPP20RequiredVariableName,
  type OCPP20SetVariableDataType,
  type OCPP20SetVariableResultType,
  ReasonCodeEnumType,
  SetVariableStatusEnumType,
  type VariableType,
} from '../../../types/index.js'
import {
  Constants,
  convertToIntOrNaN,
  getEnumStringValue,
  isEmpty,
  logger,
} from '../../../utils/index.js'
import {
  addConfigurationKey,
  buildConfigKey,
  type ChargingStation,
  getConfigurationKey,
  isSupervisionOcppKeyActive,
  isSupportedSupervisionUrl,
  resolveOcppParameterKey,
  setConfigurationKeyValue,
} from '../../index.js'
import { OCPP20Constants } from './OCPP20Constants.js'
import {
  applyPostProcess,
  buildCaseInsensitiveCompositeKey,
  enforceReportingValueSize,
  getVariableMetadata,
  isPersistent,
  isReadOnly,
  isVolatile,
  isWriteOnly,
  resolveValue,
  validateValue,
  VARIABLE_REGISTRY,
  type VariableMetadata,
} from './OCPP20VariableRegistry.js'

const isOCPP20ComponentName = (name: string): name is OCPP20ComponentName => {
  return getEnumStringValue(OCPP20ComponentName, name) != null
}
const isOCPP20RequiredVariableName = (name: string): name is OCPP20RequiredVariableName => {
  return getEnumStringValue(OCPP20RequiredVariableName, name) != null
}

const computeConfigurationKeyName = (variableMetadata: VariableMetadata): string =>
  buildConfigKey(variableMetadata.component, variableMetadata.variable, variableMetadata.instance)

const isEvseScopedVariable = (componentName: string, variableName: string): boolean =>
  componentName.toLowerCase() === OCPP20ComponentName.AlignedDataCtrlr.toLowerCase() &&
  variableName.toLowerCase() === OCPP20OptionalVariableName.SendDuringIdle.toLowerCase()

const buildScopedVariableKey = (component: ComponentType, variable: VariableType): string => {
  const baseKey = buildCaseInsensitiveCompositeKey(
    component.name,
    component.instance,
    variable.name
  )
  if (component.evse == null || !isEvseScopedVariable(component.name, variable.name)) return baseKey
  return `${baseKey}.evse.${component.evse.id.toString()}`
}

const computeScopedConfigurationKeyName = (
  variableMetadata: VariableMetadata,
  component: ComponentType
): string => {
  if (
    component.evse == null ||
    !isEvseScopedVariable(variableMetadata.component, variableMetadata.variable)
  ) {
    return computeConfigurationKeyName(variableMetadata)
  }
  const evseScope = `EVSE.${component.evse.id.toString()}`
  return buildConfigKey(
    variableMetadata.component,
    variableMetadata.variable,
    [variableMetadata.instance, evseScope].filter(value => value != null).join('.')
  )
}

interface PairedBounds {
  maxValue?: string
  minValue?: string
}

interface SavedOverrides {
  prevMax: string | undefined
  prevMin: string | undefined
}

export class OCPP20VariableManager {
  private static instance: null | OCPP20VariableManager = null

  readonly #configurationKeyNameToVariable = new Map<
    string,
    { component: string; instance?: string; variable: string }
  >(
    Object.values(VARIABLE_REGISTRY).map(variableMetadata => [
      computeConfigurationKeyName(variableMetadata),
      {
        component: variableMetadata.component,
        instance: variableMetadata.instance,
        variable: variableMetadata.variable,
      },
    ])
  )

  readonly #validComponentNames = new Set<string>(
    Object.keys(VARIABLE_REGISTRY).map(k => k.split('::')[0])
  )

  private readonly invalidVariables = new Map<string, Set<string>>() // stationId → composite keys (lower case)
  private readonly maxSetOverrides = new Map<string, Map<string, string>>() // stationId → composite key → value
  private readonly minSetOverrides = new Map<string, Map<string, string>>() // stationId → composite key → value
  private readonly runtimeOverrides = new Map<string, Map<string, string>>() // stationId → composite key → value
  private readonly validatedStations = new Set<string>() // stationId

  private constructor () {
    /* This is intentional */
  }

  public static getInstance (): OCPP20VariableManager {
    OCPP20VariableManager.instance ??= new OCPP20VariableManager()
    return OCPP20VariableManager.instance
  }

  /**
   * Enumerates every supported component scope for a registry variable.
   * Station-scoped variables return one component; EVSE-scoped variables also
   * return one component per physical EVSE.
   * @param chargingStation - Station whose Device Model topology is reported.
   * @param variableMetadata - Canonical registry metadata.
   * @returns Supported component descriptors in stable station/EVSE order.
   */
  public getSupportedComponents (
    chargingStation: ChargingStation,
    variableMetadata: VariableMetadata
  ): ComponentType[] {
    const component: ComponentType = { name: variableMetadata.component }
    if (!isEvseScopedVariable(variableMetadata.component, variableMetadata.variable)) {
      return [component]
    }
    const components = [component]
    for (const { evseId } of chargingStation.iterateEvses()) {
      if (evseId > 0) components.push({ evse: { id: evseId }, name: variableMetadata.component })
    }
    return components
  }

  public getVariables (
    chargingStation: ChargingStation,
    getVariableData: OCPP20GetVariableDataType[]
  ): OCPP20GetVariableResultType[] {
    this.validatePersistentMappings(chargingStation)
    const results: OCPP20GetVariableResultType[] = []
    for (const variableData of getVariableData) {
      try {
        const result = this.getVariable(chargingStation, variableData)
        results.push(result)
      } catch (error) {
        logger.error(
          `${chargingStation.logPrefix()} Error getting variable ${variableData.variable.name}:`,
          error
        )
        results.push({
          attributeStatus: GetVariableStatusEnumType.Rejected,
          attributeStatusInfo: {
            additionalInfo: 'Internal error occurred while retrieving variable',
            reasonCode: ReasonCodeEnumType.InternalError,
          },
          attributeType: variableData.attributeType,
          component: variableData.component,
          variable: variableData.variable,
        })
      }
    }
    return results
  }

  public invalidateMappingsCache (stationId?: string): void {
    if (stationId != null) {
      this.validatedStations.delete(stationId)
      this.invalidVariables.delete(stationId)
    } else {
      this.validatedStations.clear()
      this.invalidVariables.clear()
    }
  }

  public resetRuntimeOverrides (stationId?: string): void {
    if (stationId != null) {
      this.runtimeOverrides.delete(stationId)
      this.minSetOverrides.delete(stationId)
      this.maxSetOverrides.delete(stationId)
    } else {
      this.runtimeOverrides.clear()
      this.minSetOverrides.clear()
      this.maxSetOverrides.clear()
    }
  }

  /**
   * Resolves a persisted flat configuration key name (as shown in the UI) back to
   * its registry-defined component/variable/instance tuple, for round-tripping a
   * generic configuration change through {@link setVariables}.
   * @param name - Configuration key name (`component.variable[.instance]`).
   * @returns The resolved tuple, or `undefined` when the name is not registry-backed.
   */
  public resolveConfigurationKeyName (
    name: string
  ): undefined | { component: string; evseId?: number; instance?: string; variable: string } {
    const directMatch = this.#configurationKeyNameToVariable.get(name)
    if (directMatch != null) return directMatch

    const scopedMatch = /^(.*)\.EVSE\.(\d+)$/.exec(name)
    if (scopedMatch == null) return undefined
    const baseMatch = this.#configurationKeyNameToVariable.get(scopedMatch[1])
    if (baseMatch == null || !isEvseScopedVariable(baseMatch.component, baseMatch.variable)) {
      return undefined
    }
    return { ...baseMatch, evseId: Number(scopedMatch[2]) }
  }

  public setVariables (
    chargingStation: ChargingStation,
    setVariableData: OCPP20SetVariableDataType[]
  ): OCPP20SetVariableResultType[] {
    this.validatePersistentMappings(chargingStation)
    const stationId = this.getStationId(chargingStation)
    const pairedBounds = this.collectPairedBounds(setVariableData)
    // Pre-apply coherent MinSet/MaxSet pairs so per-item cross-check sees paired values
    const savedOverrides = this.preApplyConsistentBounds(pairedBounds, stationId)
    const results = this.applySetVariables(chargingStation, setVariableData)
    this.rollbackRejectedBounds(savedOverrides, stationId, setVariableData, results)
    return results
  }

  public validatePersistentMappings (chargingStation: ChargingStation): void {
    const stationId = this.getStationId(chargingStation)
    if (this.validatedStations.has(stationId)) return
    const invalidVariables = this.getInvalidVariables(stationId)
    invalidVariables.clear()
    for (const metaKey of Object.keys(VARIABLE_REGISTRY)) {
      this.validatePersistentVariableMapping(
        chargingStation,
        VARIABLE_REGISTRY[metaKey],
        invalidVariables
      )
    }
    this.validatedStations.add(stationId)
  }

  private applyAlignedDataCtrlrEffects (
    chargingStation: ChargingStation,
    component: ComponentType,
    variable: VariableType,
    previousValue: string | undefined,
    attributeValue: string
  ): void {
    if (component.name.toLowerCase() !== OCPP20ComponentName.AlignedDataCtrlr.toLowerCase()) return
    const variableName = variable.name.toLowerCase()
    if (variableName === OCPP20RequiredVariableName.AlignedDataInterval.toLowerCase()) {
      const alignedDataInterval = convertToIntOrNaN(attributeValue)
      const previousAlignedDataInterval = convertToIntOrNaN(previousValue)
      if (
        !Number.isNaN(alignedDataInterval) &&
        alignedDataInterval >= 0 &&
        previousValue !== attributeValue
      ) {
        chargingStation.restartAlignedMeterValues(
          !Number.isNaN(previousAlignedDataInterval) && previousAlignedDataInterval > 0
            ? secondsToMilliseconds(previousAlignedDataInterval)
            : undefined
        )
      }
    } else if (variableName === OCPP20RequiredVariableName.Enabled.toLowerCase()) {
      this.applyAlignedEnabledToggle(chargingStation, previousValue, attributeValue)
    }
  }

  private applyAlignedEnabledToggle (
    chargingStation: ChargingStation,
    previousValue: string | undefined,
    attributeValue: string
  ): void {
    if (attributeValue.trim().toLowerCase() === 'true') {
      if (previousValue?.trim().toLowerCase() !== 'true') {
        chargingStation.restartAlignedMeterValues()
      }
    } else if (previousValue?.trim().toLowerCase() === 'true') {
      chargingStation.restartAlignedMeterValues(undefined, true)
    } else {
      chargingStation.stopAlignedMeterValues()
    }
  }

  private applyBoundsAttributeSet (
    variable: VariableType,
    component: ComponentType,
    resolvedAttributeType: AttributeEnumType,
    attributeValue: string,
    variableMetadata: VariableMetadata,
    stationId: string,
    variableKey: string
  ): null | OCPP20SetVariableResultType {
    if (
      resolvedAttributeType !== AttributeEnumType.MinSet &&
      resolvedAttributeType !== AttributeEnumType.MaxSet
    ) {
      return null
    }
    const rejection = this.rejectInvalidBoundsValue(
      variable,
      component,
      resolvedAttributeType,
      attributeValue,
      variableMetadata
    )
    if (rejection != null) return rejection
    return this.applyBoundsOverride(
      variable,
      component,
      resolvedAttributeType,
      attributeValue,
      variableMetadata,
      stationId,
      variableKey
    )
  }

  private applyBoundsOverride (
    variable: VariableType,
    component: ComponentType,
    resolvedAttributeType: AttributeEnumType,
    attributeValue: string,
    variableMetadata: VariableMetadata,
    stationId: string,
    variableKey: string
  ): OCPP20SetVariableResultType {
    const intValue = convertToIntOrNaN(attributeValue)
    if (resolvedAttributeType === AttributeEnumType.MinSet) {
      const currentMax =
        this.getMaxSetOverrides(stationId).get(variableKey) ??
        (variableMetadata.max != null ? variableMetadata.max.toString() : undefined)
      if (currentMax != null && intValue > convertToIntOrNaN(currentMax)) {
        return this.rejectSet(
          variable,
          component,
          resolvedAttributeType,
          SetVariableStatusEnumType.Rejected,
          ReasonCodeEnumType.InvalidValue,
          'MinSet higher than MaxSet'
        )
      }
      this.getMinSetOverrides(stationId).set(variableKey, attributeValue)
    } else {
      const currentMin =
        this.getMinSetOverrides(stationId).get(variableKey) ??
        (variableMetadata.min != null ? variableMetadata.min.toString() : undefined)
      if (currentMin != null && intValue < convertToIntOrNaN(currentMin)) {
        return this.rejectSet(
          variable,
          component,
          resolvedAttributeType,
          SetVariableStatusEnumType.Rejected,
          ReasonCodeEnumType.InvalidValue,
          'MaxSet lower than MinSet'
        )
      }
      this.getMaxSetOverrides(stationId).set(variableKey, attributeValue)
    }
    return {
      attributeStatus: SetVariableStatusEnumType.Accepted,
      attributeType: resolvedAttributeType,
      component,
      variable,
    }
  }

  private applySampledDataCtrlrEffects (
    chargingStation: ChargingStation,
    component: ComponentType,
    variable: VariableType,
    previousValue: string | undefined,
    attributeValue: string
  ): void {
    if (component.name.toLowerCase() !== OCPP20ComponentName.SampledDataCtrlr.toLowerCase()) return
    const variableName = variable.name.toLowerCase()
    const intervalSeconds = convertToIntOrNaN(attributeValue)
    const previousIntervalSeconds = convertToIntOrNaN(
      previousValue ??
        (variableName === OCPP20RequiredVariableName.TxUpdatedInterval.toLowerCase()
          ? Constants.DEFAULT_TX_UPDATED_INTERVAL_SECONDS.toString()
          : '0')
    )
    if (Number.isNaN(intervalSeconds) || intervalSeconds < 0 || previousValue === attributeValue) {
      return
    }
    const previousInterval =
      !Number.isNaN(previousIntervalSeconds) && previousIntervalSeconds > 0
        ? secondsToMilliseconds(previousIntervalSeconds)
        : undefined
    if (variableName === OCPP20RequiredVariableName.TxUpdatedInterval.toLowerCase()) {
      chargingStation.restartTransactionMeterValues(
        'updated',
        secondsToMilliseconds(intervalSeconds),
        previousInterval
      )
    } else if (variableName === OCPP20RequiredVariableName.TxEndedInterval.toLowerCase()) {
      chargingStation.restartTransactionMeterValues(
        'ended',
        secondsToMilliseconds(intervalSeconds),
        previousInterval
      )
    }
  }

  private applySetVariables (
    chargingStation: ChargingStation,
    setVariableData: OCPP20SetVariableDataType[]
  ): OCPP20SetVariableResultType[] {
    const results: OCPP20SetVariableResultType[] = []
    for (const variableData of setVariableData) {
      try {
        const result = this.setVariable(chargingStation, variableData)
        results.push(result)
      } catch (error) {
        logger.error(
          `${chargingStation.logPrefix()} Error setting variable ${variableData.variable.name}:`,
          error
        )
        results.push({
          attributeStatus: SetVariableStatusEnumType.Rejected,
          attributeStatusInfo: {
            additionalInfo: 'Internal error occurred while setting variable',
            reasonCode: ReasonCodeEnumType.InternalError,
          },
          attributeType: variableData.attributeType ?? AttributeEnumType.Actual,
          component: variableData.component,
          variable: variableData.variable,
        })
      }
    }
    return results
  }

  private collectPairedBounds (
    setVariableData: OCPP20SetVariableDataType[]
  ): Map<string, PairedBounds> {
    const pairedBounds = new Map<string, PairedBounds>()
    for (const variableData of setVariableData) {
      const resolvedAttr = variableData.attributeType ?? AttributeEnumType.Actual
      if (resolvedAttr !== AttributeEnumType.MinSet && resolvedAttr !== AttributeEnumType.MaxSet) {
        continue
      }
      const varKey = buildScopedVariableKey(variableData.component, variableData.variable)
      const pairedBoundsEntry = pairedBounds.get(varKey) ?? {}
      if (resolvedAttr === AttributeEnumType.MinSet) {
        pairedBoundsEntry.minValue = variableData.attributeValue
      } else {
        pairedBoundsEntry.maxValue = variableData.attributeValue
      }
      pairedBounds.set(varKey, pairedBoundsEntry)
    }
    return pairedBounds
  }

  private enforceIntegerBoundsOverrides (
    variable: VariableType,
    component: ComponentType,
    resolvedAttributeType: AttributeEnumType,
    stationId: string,
    variableKey: string,
    attributeValue: string,
    variableMetadata: VariableMetadata
  ): null | OCPP20SetVariableResultType {
    if (variableMetadata.dataType !== DataEnumType.integer) return null
    const num = convertToIntOrNaN(attributeValue)
    if (Number.isNaN(num)) return null
    const overrideMinRaw = this.getMinSetOverrides(stationId).get(variableKey)
    if (overrideMinRaw != null) {
      const overrideMin = convertToIntOrNaN(overrideMinRaw)
      if (!Number.isNaN(overrideMin) && num < overrideMin) {
        return this.rejectSet(
          variable,
          component,
          resolvedAttributeType,
          SetVariableStatusEnumType.Rejected,
          ReasonCodeEnumType.ValueTooLow,
          'Value below MinSet override'
        )
      }
    }
    const overrideMaxRaw = this.getMaxSetOverrides(stationId).get(variableKey)
    if (overrideMaxRaw != null) {
      const overrideMax = convertToIntOrNaN(overrideMaxRaw)
      if (!Number.isNaN(overrideMax) && num > overrideMax) {
        return this.rejectSet(
          variable,
          component,
          resolvedAttributeType,
          SetVariableStatusEnumType.Rejected,
          ReasonCodeEnumType.ValueTooHigh,
          'Value above MaxSet override'
        )
      }
    }
    return null
  }

  private getInvalidVariables (stationId: string): Set<string> {
    let set = this.invalidVariables.get(stationId)
    if (set == null) {
      set = new Set<string>()
      this.invalidVariables.set(stationId, set)
    }
    return set
  }

  private getMaxSetOverrides (stationId: string): Map<string, string> {
    let map = this.maxSetOverrides.get(stationId)
    if (map == null) {
      map = new Map<string, string>()
      this.maxSetOverrides.set(stationId, map)
    }
    return map
  }

  private getMinSetOverrides (stationId: string): Map<string, string> {
    let map = this.minSetOverrides.get(stationId)
    if (map == null) {
      map = new Map<string, string>()
      this.minSetOverrides.set(stationId, map)
    }
    return map
  }

  private getRuntimeOverrides (stationId: string): Map<string, string> {
    let map = this.runtimeOverrides.get(stationId)
    if (map == null) {
      map = new Map<string, string>()
      this.runtimeOverrides.set(stationId, map)
    }
    return map
  }

  private getStationId (chargingStation: ChargingStation): string {
    const stationId = chargingStation.stationInfo?.hashId
    if (stationId == null) {
      throw new BaseError('ChargingStation has no stationInfo.hashId, cannot identify station')
    }
    return stationId
  }

  private getVariable (
    chargingStation: ChargingStation,
    variableData: OCPP20GetVariableDataType
  ): OCPP20GetVariableResultType {
    const { attributeType, component, variable } = variableData
    const requestedAttributeType = attributeType
    const resolvedAttributeType = requestedAttributeType ?? AttributeEnumType.Actual
    const stationId = this.getStationId(chargingStation)
    const invalidVariables = this.getInvalidVariables(stationId)

    if (!this.isComponentValid(chargingStation, component)) {
      return this.rejectGet(
        variable,
        component,
        requestedAttributeType,
        GetVariableStatusEnumType.UnknownComponent,
        ReasonCodeEnumType.NotFound,
        `Component ${component.name} is not supported by this charging station`
      )
    }

    if (!this.isVariableSupported(component, variable)) {
      return this.rejectGet(
        variable,
        component,
        requestedAttributeType,
        GetVariableStatusEnumType.UnknownVariable,
        ReasonCodeEnumType.NotFound,
        `Variable ${variable.name} is not supported for component ${component.name}`
      )
    }

    const variableMetadata = getVariableMetadata(
      component.name,
      variable.name,
      variable.instance ?? component.instance
    )
    if (
      variableMetadata != null &&
      isWriteOnly(variableMetadata) &&
      resolvedAttributeType === AttributeEnumType.Actual
    ) {
      return this.rejectGet(
        variable,
        component,
        resolvedAttributeType,
        GetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.WriteOnly,
        `Variable ${variable.name} is write-only and cannot be retrieved`
      )
    }
    if (!variableMetadata?.supportedAttributes.includes(resolvedAttributeType)) {
      return this.rejectGet(
        variable,
        component,
        resolvedAttributeType,
        GetVariableStatusEnumType.NotSupportedAttributeType,
        ReasonCodeEnumType.UnsupportedParam,
        `Attribute type ${resolvedAttributeType} is not supported for variable ${variable.name}`
      )
    }

    const variableKey = buildScopedVariableKey(component, variable)
    if (invalidVariables.has(variableKey)) {
      return this.rejectGet(
        variable,
        component,
        resolvedAttributeType,
        GetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.InternalError,
        'Variable mapping invalid (startup self-check failed)'
      )
    }

    if (resolvedAttributeType === AttributeEnumType.MinSet) {
      return this.resolveSetAttribute(
        variable,
        component,
        resolvedAttributeType,
        variableKey,
        this.getMinSetOverrides(stationId),
        variableMetadata.min
      )
    }
    if (resolvedAttributeType === AttributeEnumType.MaxSet) {
      return this.resolveSetAttribute(
        variable,
        component,
        resolvedAttributeType,
        variableKey,
        this.getMaxSetOverrides(stationId),
        variableMetadata.max
      )
    }

    let variableValue = this.resolveVariableValue(chargingStation, component, variable)

    if (isEmpty(variableValue)) {
      return this.resolveEmptyValueResult(
        variable,
        component,
        resolvedAttributeType,
        variableMetadata.supportsTarget
      )
    }

    variableValue = this.truncateToReportingValueSize(
      chargingStation,
      variableValue,
      invalidVariables
    )
    return {
      attributeStatus: GetVariableStatusEnumType.Accepted,
      attributeType: resolvedAttributeType,
      attributeValue: variableValue,
      component,
      variable,
    }
  }

  private isComponentValid (chargingStation: ChargingStation, component: ComponentType): boolean {
    if (!this.#validComponentNames.has(component.name)) return false
    if (component.evse?.id === 0) return false
    if (component.evse == null) return true
    const evseStatus = chargingStation.getEvseStatus(component.evse.id)
    if (evseStatus == null) return false
    return (
      component.evse.connectorId == null || evseStatus.connectors.has(component.evse.connectorId)
    )
  }

  private isVariableSupported (component: ComponentType, variable: VariableType): boolean {
    if (
      component.name.toLowerCase() === OCPP20ComponentName.AlignedDataCtrlr.toLowerCase() &&
      component.evse != null &&
      (!isEvseScopedVariable(component.name, variable.name) || component.evse.connectorId != null)
    ) {
      return false
    }
    return (
      getVariableMetadata(component.name, variable.name, variable.instance ?? component.instance) !=
        null || getVariableMetadata(component.name, variable.name) != null
    )
  }

  private persistVariableValue (
    chargingStation: ChargingStation,
    variableMetadata: VariableMetadata,
    configurationKeyName: string,
    previousValue: string | undefined,
    attributeValue: string
  ): boolean {
    if (!isPersistent(variableMetadata) || isWriteOnly(variableMetadata)) return false
    const configKey = getConfigurationKey(chargingStation, configurationKeyName)
    if (configKey == null) {
      addConfigurationKey(
        chargingStation,
        configurationKeyName,
        attributeValue,
        {
          readonly: isReadOnly(variableMetadata),
          reboot: variableMetadata.rebootRequired === true,
        },
        { overwrite: false, save: true }
      )
    } else if (configKey.value !== attributeValue) {
      setConfigurationKeyValue(chargingStation, configurationKeyName, attributeValue)
    }
    return (
      (variableMetadata.rebootRequired === true ||
        getConfigurationKey(chargingStation, configurationKeyName)?.reboot === true) &&
      previousValue !== attributeValue
    )
  }

  private preApplyConsistentBounds (
    pairedBounds: Map<string, PairedBounds>,
    stationId: string
  ): Map<string, SavedOverrides> {
    const savedOverrides = new Map<string, SavedOverrides>()
    for (const [varKey, pair] of pairedBounds) {
      if (pair.minValue == null || pair.maxValue == null) continue
      const newMin = convertToIntOrNaN(pair.minValue)
      const newMax = convertToIntOrNaN(pair.maxValue)
      if (Number.isNaN(newMin) || Number.isNaN(newMax) || newMin > newMax) continue
      savedOverrides.set(varKey, {
        prevMax: this.getMaxSetOverrides(stationId).get(varKey),
        prevMin: this.getMinSetOverrides(stationId).get(varKey),
      })
      this.getMinSetOverrides(stationId).set(varKey, pair.minValue)
      this.getMaxSetOverrides(stationId).set(varKey, pair.maxValue)
    }
    return savedOverrides
  }

  private rejectGet (
    variable: VariableType,
    component: ComponentType,
    attributeType: AttributeEnumType | undefined,
    status: GetVariableStatusEnumType,
    reason: ReasonCodeEnumType,
    info: string
  ): OCPP20GetVariableResultType {
    const truncatedInfo = info.length > 50 ? info.slice(0, 50) : info
    return {
      attributeStatus: status,
      attributeStatusInfo: {
        additionalInfo: truncatedInfo,
        reasonCode: reason,
      },
      attributeType: attributeType ?? AttributeEnumType.Actual,
      component,
      variable,
    }
  }

  private rejectInvalidBoundsValue (
    variable: VariableType,
    component: ComponentType,
    resolvedAttributeType: AttributeEnumType,
    attributeValue: string,
    variableMetadata: VariableMetadata
  ): null | OCPP20SetVariableResultType {
    if (variableMetadata.dataType !== DataEnumType.integer) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.InvalidValue,
        'MinSet/MaxSet only valid for integer data type'
      )
    }
    const signedIntegerPattern = /^-?\d+$/
    if (!signedIntegerPattern.test(attributeValue)) {
      if (/^-?\d+\.\d+$/.test(attributeValue)) {
        return this.rejectSet(
          variable,
          component,
          resolvedAttributeType,
          SetVariableStatusEnumType.Rejected,
          ReasonCodeEnumType.InvalidValue,
          'Integer must not be decimal'
        )
      }
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.InvalidValue,
        'Integer required for MinSet/MaxSet'
      )
    }
    const intValue = convertToIntOrNaN(attributeValue)
    if (Number.isNaN(intValue)) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.InvalidValue,
        'Integer required for MinSet/MaxSet'
      )
    }
    if (variableMetadata.min != null && intValue < variableMetadata.min) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.ValueTooLow,
        'Value below metadata minimum'
      )
    }
    if (variableMetadata.max != null && intValue > variableMetadata.max) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.ValueTooHigh,
        'Value above metadata maximum'
      )
    }
    return null
  }

  private rejectInvalidVariableMapping (
    variable: VariableType,
    component: ComponentType,
    resolvedAttributeType: AttributeEnumType,
    variableKey: string,
    invalidVariables: Set<string>,
    variableMetadata: VariableMetadata
  ): null | OCPP20SetVariableResultType {
    if (invalidVariables.has(variableKey) && resolvedAttributeType === AttributeEnumType.Actual) {
      if (!isWriteOnly(variableMetadata)) {
        return this.rejectSet(
          variable,
          component,
          resolvedAttributeType,
          SetVariableStatusEnumType.Rejected,
          ReasonCodeEnumType.InternalError,
          'Variable mapping invalid (startup self-check failed)'
        )
      }
      invalidVariables.delete(variableKey)
    }
    return null
  }

  private rejectOversizedActualValue (
    chargingStation: ChargingStation,
    invalidVariables: Set<string>,
    component: ComponentType,
    variable: VariableType,
    resolvedAttributeType: AttributeEnumType,
    attributeValue: string
  ): null | OCPP20SetVariableResultType {
    if (resolvedAttributeType !== AttributeEnumType.Actual) return null
    // Enforce ConfigurationValueSize and ValueSize limits (only at set time).
    // Effective limit selection rules (spec-aligned):
    // 1. Read ConfigurationValueSize and ValueSize if present and valid (>0).
    // 2. If both valid, use the smaller positive value.
    // 3. If only one valid, use that value.
    // 4. If neither valid/positive, fallback to `OCPP20Constants.MAX_CONFIGURATION_VALUE_SIZE` (OCPP 2.0.1 §2.1.20 maxLimit = 1000).
    // 5. Enforce absolute upper cap of `OCPP20Constants.MAX_CONFIGURATION_VALUE_SIZE` (SetVariableDataType.attributeValue = string[0..1000]).
    // 6. Reject with TooLargeElement when attributeValue length strictly exceeds effectiveLimit.
    const configurationValueSizeKey = buildCaseInsensitiveCompositeKey(
      OCPP20ComponentName.DeviceDataCtrlr,
      undefined,
      OCPP20OptionalVariableName.ConfigurationValueSize
    )
    const valueSizeKey = buildCaseInsensitiveCompositeKey(
      OCPP20ComponentName.DeviceDataCtrlr,
      undefined,
      OCPP20OptionalVariableName.ValueSize
    )
    let configurationValueSizeRaw: string | undefined
    let valueSizeRaw: string | undefined
    if (!invalidVariables.has(configurationValueSizeKey)) {
      configurationValueSizeRaw = getConfigurationKey(
        chargingStation,
        buildConfigKey(
          OCPP20ComponentName.DeviceDataCtrlr,
          OCPP20OptionalVariableName.ConfigurationValueSize
        )
      )?.value
    }
    if (!invalidVariables.has(valueSizeKey)) {
      valueSizeRaw = getConfigurationKey(
        chargingStation,
        buildConfigKey(OCPP20ComponentName.DeviceDataCtrlr, OCPP20OptionalVariableName.ValueSize)
      )?.value
    }
    const cfgLimit = convertToIntOrNaN(configurationValueSizeRaw ?? '')
    const valLimit = convertToIntOrNaN(valueSizeRaw ?? '')
    let effectiveLimit: number | undefined
    if (!Number.isNaN(cfgLimit) && cfgLimit > 0) {
      effectiveLimit = cfgLimit
    }
    if (!Number.isNaN(valLimit) && valLimit > 0) {
      effectiveLimit = effectiveLimit != null ? Math.min(effectiveLimit, valLimit) : valLimit
    }
    if (effectiveLimit == null || effectiveLimit <= 0) {
      effectiveLimit = OCPP20Constants.MAX_CONFIGURATION_VALUE_SIZE
    }
    if (effectiveLimit > OCPP20Constants.MAX_CONFIGURATION_VALUE_SIZE) {
      effectiveLimit = OCPP20Constants.MAX_CONFIGURATION_VALUE_SIZE
    }
    if (attributeValue.length > effectiveLimit) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.TooLargeElement,
        `Value length exceeds effective size limit (${effectiveLimit.toString()})`
      )
    }
    return null
  }

  private rejectSet (
    variable: VariableType,
    component: ComponentType,
    attributeType: AttributeEnumType,
    status: SetVariableStatusEnumType,
    reason: ReasonCodeEnumType,
    info: string
  ): OCPP20SetVariableResultType {
    const truncatedInfo = info.length > 50 ? info.slice(0, 50) : info
    return {
      attributeStatus: status,
      attributeStatusInfo: {
        additionalInfo: truncatedInfo,
        reasonCode: reason,
      },
      attributeType,
      component,
      variable,
    }
  }

  private rejectUnsupportedSetTarget (
    chargingStation: ChargingStation,
    component: ComponentType,
    variable: VariableType,
    resolvedAttributeType: AttributeEnumType
  ): null | OCPP20SetVariableResultType {
    if (!this.isComponentValid(chargingStation, component)) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.UnknownComponent,
        ReasonCodeEnumType.NotFound,
        `Component ${component.name} is not supported by this charging station`
      )
    }
    if (!this.isVariableSupported(component, variable)) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.UnknownVariable,
        ReasonCodeEnumType.NotFound,
        `Variable ${variable.name} is not supported for component ${component.name}`
      )
    }
    return null
  }

  private resolveEmptyValueResult (
    variable: VariableType,
    component: ComponentType,
    attributeType: AttributeEnumType,
    supportsTarget: boolean | undefined
  ): OCPP20GetVariableResultType {
    // Accept empty Target value when target is unset (B06.FR.13)
    if (attributeType === AttributeEnumType.Target && supportsTarget === true) {
      return {
        attributeStatus: GetVariableStatusEnumType.Accepted,
        attributeType,
        attributeValue: '',
        component,
        variable,
      }
    }
    return this.rejectGet(
      variable,
      component,
      attributeType,
      GetVariableStatusEnumType.Rejected,
      ReasonCodeEnumType.InvalidValue,
      'Resolved variable value is empty'
    )
  }

  private resolvePersistentVariableValue (
    chargingStation: ChargingStation,
    component: ComponentType,
    variableMetadata: VariableMetadata,
    value: string
  ): string {
    if (isPersistent(variableMetadata) && !isWriteOnly(variableMetadata)) {
      const evseScoped = isEvseScopedVariable(variableMetadata.component, variableMetadata.variable)
      const configurationKeyName = computeScopedConfigurationKeyName(variableMetadata, component)
      let cfg = getConfigurationKey(chargingStation, configurationKeyName)

      if (cfg == null && evseScoped) {
        cfg = getConfigurationKey(chargingStation, computeConfigurationKeyName(variableMetadata))
      }
      if (cfg == null && !evseScoped) {
        addConfigurationKey(
          chargingStation,
          configurationKeyName,
          value,
          {
            readonly: isReadOnly(variableMetadata),
            reboot: variableMetadata.rebootRequired === true,
          },
          {
            overwrite: false,
          }
        )
        cfg = getConfigurationKey(chargingStation, configurationKeyName)
      }

      if (cfg?.value) {
        value = cfg.value
      }
    }

    return value
  }

  private resolveRejectedBounds (
    varKey: string,
    setVariableData: OCPP20SetVariableDataType[],
    results: OCPP20SetVariableResultType[]
  ): { maxRejected: boolean; minRejected: boolean } {
    let minRejected = false
    let maxRejected = false
    for (let i = 0; i < setVariableData.length; i++) {
      const data = setVariableData[i]
      const resolvedAttr = data.attributeType ?? AttributeEnumType.Actual
      if (resolvedAttr !== AttributeEnumType.MinSet && resolvedAttr !== AttributeEnumType.MaxSet) {
        continue
      }
      const itemKey = buildScopedVariableKey(data.component, data.variable)
      if (itemKey !== varKey) continue
      if (
        resolvedAttr === AttributeEnumType.MinSet &&
        results[i].attributeStatus !== SetVariableStatusEnumType.Accepted
      ) {
        minRejected = true
      }
      if (
        resolvedAttr === AttributeEnumType.MaxSet &&
        results[i].attributeStatus !== SetVariableStatusEnumType.Accepted
      ) {
        maxRejected = true
      }
    }
    return { maxRejected, minRejected }
  }

  private resolveSetAttribute (
    variable: VariableType,
    component: ComponentType,
    attributeType: AttributeEnumType,
    variableKey: string,
    overrides: Map<string, string>,
    metadataValue: number | undefined
  ): OCPP20GetVariableResultType {
    if (metadataValue == null && overrides.get(variableKey) == null) {
      return this.rejectGet(
        variable,
        component,
        attributeType,
        GetVariableStatusEnumType.NotSupportedAttributeType,
        ReasonCodeEnumType.UnsupportedParam,
        `Attribute type ${attributeType} is not supported for variable ${variable.name}`
      )
    }
    return {
      attributeStatus: GetVariableStatusEnumType.Accepted,
      attributeType,
      attributeValue:
        overrides.get(variableKey) ?? (metadataValue != null ? metadataValue.toString() : ''),
      component,
      variable,
    }
  }

  private resolveVariableDefaults (
    chargingStation: ChargingStation,
    variableMetadata: VariableMetadata,
    value: string
  ): string {
    if (
      variableMetadata.variable === (OCPP20OptionalVariableName.HeartbeatInterval as string) &&
      !value
    ) {
      value = millisecondsToSeconds(chargingStation.getHeartbeatInterval()).toString()
    }
    if (
      variableMetadata.variable === (OCPP20OptionalVariableName.WebSocketPingInterval as string) &&
      !value
    ) {
      value = chargingStation.getWebSocketPingInterval().toString()
    }
    if (
      variableMetadata.variable === (OCPP20RequiredVariableName.TxUpdatedInterval as string) &&
      !value
    ) {
      value = Constants.DEFAULT_TX_UPDATED_INTERVAL_SECONDS.toString()
    }

    return value
  }

  private resolveVariableValue (
    chargingStation: ChargingStation,
    component: ComponentType,
    variable: VariableType
  ): string {
    const variableMetadata = getVariableMetadata(
      component.name,
      variable.name,
      variable.instance ?? component.instance
    )
    if (!variableMetadata) return ''

    const compositeKey = buildScopedVariableKey(component, variable)

    let value = resolveValue(chargingStation, variableMetadata)

    value = this.resolvePersistentVariableValue(chargingStation, component, variableMetadata, value)

    if (isVolatile(variableMetadata) && !isReadOnly(variableMetadata)) {
      const stationId = this.getStationId(chargingStation)
      const override = this.getRuntimeOverrides(stationId).get(compositeKey)
      if (override != null) {
        value = override
      }
    }

    value = this.resolveVariableDefaults(chargingStation, variableMetadata, value)

    value = applyPostProcess(chargingStation, variableMetadata, value)
    return value
  }

  private restartIntervalTimers (
    chargingStation: ChargingStation,
    variable: VariableType,
    attributeValue: string
  ): void {
    if (
      variable.name === (OCPP20OptionalVariableName.HeartbeatInterval as string) &&
      !Number.isNaN(convertToIntOrNaN(attributeValue)) &&
      convertToIntOrNaN(attributeValue) > 0
    ) {
      chargingStation.restartHeartbeat()
    }
    if (
      variable.name === (OCPP20OptionalVariableName.WebSocketPingInterval as string) &&
      !Number.isNaN(convertToIntOrNaN(attributeValue)) &&
      convertToIntOrNaN(attributeValue) >= 0
    ) {
      chargingStation.restartWebSocketPing()
    }
  }

  private restoreBoundOverride (
    overrides: Map<string, string>,
    varKey: string,
    previousValue: string | undefined
  ): void {
    if (previousValue != null) {
      overrides.set(varKey, previousValue)
    } else {
      overrides.delete(varKey)
    }
  }

  private rollbackRejectedBounds (
    savedOverrides: Map<string, SavedOverrides>,
    stationId: string,
    setVariableData: OCPP20SetVariableDataType[],
    results: OCPP20SetVariableResultType[]
  ): void {
    for (const [varKey, saved] of savedOverrides) {
      const { maxRejected, minRejected } = this.resolveRejectedBounds(
        varKey,
        setVariableData,
        results
      )
      if (minRejected) {
        this.restoreBoundOverride(this.getMinSetOverrides(stationId), varKey, saved.prevMin)
      }
      if (maxRejected) {
        this.restoreBoundOverride(this.getMaxSetOverrides(stationId), varKey, saved.prevMax)
      }
    }
  }

  private settleEnergyMeasurandsIfNeeded (
    chargingStation: ChargingStation,
    component: ComponentType,
    variable: VariableType,
    previousValue: string | undefined,
    attributeValue: string
  ): void {
    if (previousValue === attributeValue) return
    const componentName = component.name.toLowerCase()
    const variableName = variable.name.toLowerCase()
    const changesEnergyMeasurands =
      (componentName === OCPP20ComponentName.SampledDataCtrlr.toLowerCase() &&
        (variableName === OCPP20RequiredVariableName.TxUpdatedMeasurands.toLowerCase() ||
          variableName === OCPP20RequiredVariableName.TxEndedMeasurands.toLowerCase())) ||
      (componentName === OCPP20ComponentName.AlignedDataCtrlr.toLowerCase() &&
        variableName === OCPP20RequiredVariableName.Measurands.toLowerCase())
    if (changesEnergyMeasurands) chargingStation.settleTransactionEnergyMeterValues()
  }

  private setVariable (
    chargingStation: ChargingStation,
    variableData: OCPP20SetVariableDataType
  ): OCPP20SetVariableResultType {
    const { attributeType, attributeValue, component, variable } = variableData
    const resolvedAttributeType = attributeType ?? AttributeEnumType.Actual
    const stationId = this.getStationId(chargingStation)
    const invalidVariables = this.getInvalidVariables(stationId)
    const variableKey = buildScopedVariableKey(component, variable)

    const unsupportedTargetRejection = this.rejectUnsupportedSetTarget(
      chargingStation,
      component,
      variable,
      resolvedAttributeType
    )
    if (unsupportedTargetRejection != null) return unsupportedTargetRejection

    const variableMetadata = getVariableMetadata(
      component.name,
      variable.name,
      variable.instance ?? component.instance
    )
    if (!variableMetadata?.supportedAttributes.includes(resolvedAttributeType)) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.NotSupportedAttributeType,
        ReasonCodeEnumType.UnsupportedParam,
        `Attribute type ${resolvedAttributeType} is not supported for variable ${variable.name}`
      )
    }
    const invalidMappingRejection = this.rejectInvalidVariableMapping(
      variable,
      component,
      resolvedAttributeType,
      variableKey,
      invalidVariables,
      variableMetadata
    )
    if (invalidMappingRejection != null) return invalidMappingRejection

    // Handle MinSet / MaxSet attribute setting (allowed even if Actual is ReadOnly)
    const boundsRejection = this.applyBoundsAttributeSet(
      variable,
      component,
      resolvedAttributeType,
      attributeValue,
      variableMetadata,
      stationId,
      variableKey
    )
    if (boundsRejection != null) return boundsRejection

    if (isReadOnly(variableMetadata)) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.ReadOnly,
        `Variable ${variable.name} is read-only`
      )
    }

    const oversizedRejection = this.rejectOversizedActualValue(
      chargingStation,
      invalidVariables,
      component,
      variable,
      resolvedAttributeType,
      attributeValue
    )
    if (oversizedRejection != null) return oversizedRejection

    const valueRejection = this.validateSetValue(
      variable,
      component,
      resolvedAttributeType,
      attributeValue,
      variableMetadata,
      stationId,
      variableKey
    )
    if (valueRejection != null) return valueRejection

    const configurationKeyName = computeScopedConfigurationKeyName(variableMetadata, component)
    // A supervision OCPP key that is a settable registry variable can be
    // pointed at an endpoint the transport cannot dial; enforce the same
    // dialability guard as the OCPP 1.6 ChangeConfiguration handler. A key
    // matches a component-scoped write key only when its resolved spelling
    // is namespaced, so flat unmapped keys are inert here, as is the
    // BootNotification heartbeat-interval write: a supervision key resolving
    // to HeartbeatInterval is a contradictory configuration. The dial-time
    // parse remains fail-closed for both.
    if (
      isSupervisionOcppKeyActive(chargingStation) &&
      configurationKeyName ===
        resolveOcppParameterKey(
          chargingStation.stationInfo.ocppVersion,
          chargingStation.stationInfo.supervisionUrlOcppKey
        ) &&
      !isSupportedSupervisionUrl(attributeValue)
    ) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        ReasonCodeEnumType.InvalidValue,
        'The supervision URL is not dialable'
      )
    }
    const previousValue =
      this.getRuntimeOverrides(stationId).get(variableKey) ??
      getConfigurationKey(chargingStation, configurationKeyName)?.value

    this.settleEnergyMeasurandsIfNeeded(
      chargingStation,
      component,
      variable,
      previousValue,
      attributeValue
    )

    const rebootRequired = this.persistVariableValue(
      chargingStation,
      variableMetadata,
      configurationKeyName,
      previousValue,
      attributeValue
    )

    // Heartbeat & WS ping interval dynamic restarts
    this.restartIntervalTimers(chargingStation, variable, attributeValue)

    this.applyAlignedDataCtrlrEffects(
      chargingStation,
      component,
      variable,
      previousValue,
      attributeValue
    )

    // Apply volatile runtime override generically (single location)
    if (isVolatile(variableMetadata)) {
      this.getRuntimeOverrides(stationId).set(variableKey, attributeValue)
    }

    this.applySampledDataCtrlrEffects(
      chargingStation,
      component,
      variable,
      previousValue,
      attributeValue
    )

    if (rebootRequired) {
      return {
        attributeStatus: SetVariableStatusEnumType.RebootRequired,
        attributeStatusInfo: {
          additionalInfo: 'Value changed, reboot required to take effect',
          reasonCode: ReasonCodeEnumType.NoError,
        },
        attributeType: resolvedAttributeType,
        component,
        variable,
      }
    }

    return {
      attributeStatus: SetVariableStatusEnumType.Accepted,
      attributeType: resolvedAttributeType,
      component,
      variable,
    }
  }

  private truncateToReportingValueSize (
    chargingStation: ChargingStation,
    variableValue: string,
    invalidVariables: Set<string>
  ): string {
    const reportingValueSizeKey = buildCaseInsensitiveCompositeKey(
      OCPP20ComponentName.DeviceDataCtrlr,
      undefined,
      OCPP20OptionalVariableName.ReportingValueSize
    )
    const valueSizeKey = buildCaseInsensitiveCompositeKey(
      OCPP20ComponentName.DeviceDataCtrlr,
      undefined,
      OCPP20OptionalVariableName.ValueSize
    )
    let valueSize: string | undefined
    let reportingValueSize: string | undefined
    if (!invalidVariables.has(valueSizeKey)) {
      valueSize = getConfigurationKey(
        chargingStation,
        buildConfigKey(OCPP20ComponentName.DeviceDataCtrlr, OCPP20OptionalVariableName.ValueSize)
      )?.value
    }
    if (!invalidVariables.has(reportingValueSizeKey)) {
      reportingValueSize = getConfigurationKey(
        chargingStation,
        buildConfigKey(
          OCPP20ComponentName.DeviceDataCtrlr,
          OCPP20OptionalVariableName.ReportingValueSize
        )
      )?.value
    }
    let truncatedValue = variableValue
    // Apply ValueSize first then ReportingValueSize
    if (valueSize) {
      truncatedValue = enforceReportingValueSize(truncatedValue, valueSize)
    }
    if (reportingValueSize) {
      truncatedValue = enforceReportingValueSize(truncatedValue, reportingValueSize)
    }
    // Reporting absolute cap (OCPP 2.0.1 §2.1.21 ReportingValueSize maxLimit = 2500)
    if (truncatedValue.length > OCPP20Constants.MAX_REPORTING_VALUE_SIZE) {
      truncatedValue = truncatedValue.slice(0, OCPP20Constants.MAX_REPORTING_VALUE_SIZE)
    }
    return truncatedValue
  }

  private validatePersistentVariableMapping (
    chargingStation: ChargingStation,
    variableMetadata: VariableMetadata,
    invalidVariables: Set<string>
  ): void {
    // Enforce persistent non-write-only variables across components
    if (!isPersistent(variableMetadata)) {
      return
    }
    if (isWriteOnly(variableMetadata)) {
      return
    }
    // Instance-scoped persistent variables are also auto-created when defaultValue is defined
    const configurationKeyName = computeConfigurationKeyName(variableMetadata)
    const configurationKey = getConfigurationKey(chargingStation, configurationKeyName)
    const variableKey = buildCaseInsensitiveCompositeKey(
      variableMetadata.component,
      variableMetadata.instance,
      variableMetadata.variable
    )
    if (configurationKey != null) {
      return
    }
    // Allow size limit variables to remain intentionally unset.
    if (
      variableMetadata.variable === (OCPP20OptionalVariableName.ConfigurationValueSize as string) ||
      variableMetadata.variable === (OCPP20OptionalVariableName.ValueSize as string) ||
      variableMetadata.variable === (OCPP20OptionalVariableName.ReportingValueSize as string)
    ) {
      return
    }
    // Skip auto-creation for instance-scoped persistent variables (e.g. MessageAttemptInterval)
    // so that first getVariables call returns default without persisting; persistence occurs on first successful set.
    if (variableMetadata.instance != null) {
      return
    }
    const defaultValue = variableMetadata.defaultValue
    if (defaultValue == null) {
      invalidVariables.add(variableKey)
      if (variableMetadata.required === true) {
        logger.error(
          `${chargingStation.logPrefix()} Missing required configuration key mapping and no default for variable '${configurationKeyName}'`
        )
      } else {
        logger.warn(
          `${chargingStation.logPrefix()} Missing optional configuration key mapping and no default for variable '${configurationKeyName}'`
        )
      }
      return
    }
    addConfigurationKey(
      chargingStation,
      configurationKeyName,
      defaultValue,
      {
        readonly: isReadOnly(variableMetadata),
        reboot: variableMetadata.rebootRequired === true,
      },
      { overwrite: false }
    )
    logger.info(
      `${chargingStation.logPrefix()} Added missing configuration key for variable '${configurationKeyName}' with default '${defaultValue}'`
    )
  }

  private validateSetValue (
    variable: VariableType,
    component: ComponentType,
    resolvedAttributeType: AttributeEnumType,
    attributeValue: string,
    variableMetadata: VariableMetadata,
    stationId: string,
    variableKey: string
  ): null | OCPP20SetVariableResultType {
    // Narrow component.name and variable.name for enum-safe comparison
    if (
      isOCPP20ComponentName(component.name) &&
      component.name === OCPP20ComponentName.AuthCtrlr &&
      isOCPP20RequiredVariableName(variable.name) &&
      variable.name === OCPP20RequiredVariableName.AuthorizeRemoteStart
    ) {
      const normalizedValue = attributeValue.toLowerCase()
      if (normalizedValue !== 'true' && normalizedValue !== 'false') {
        return this.rejectSet(
          variable,
          component,
          resolvedAttributeType,
          SetVariableStatusEnumType.Rejected,
          ReasonCodeEnumType.InvalidValue,
          'AuthorizeRemoteStart must be "true" or "false"'
        )
      }
      return null
    }
    const validation = validateValue(variableMetadata, attributeValue)
    if (!validation.ok) {
      return this.rejectSet(
        variable,
        component,
        resolvedAttributeType,
        SetVariableStatusEnumType.Rejected,
        validation.reason ?? ReasonCodeEnumType.InvalidValue,
        validation.info ?? 'Invalid value'
      )
    }
    // Enforce dynamic MinSet/MaxSet overrides for integer values
    return this.enforceIntegerBoundsOverrides(
      variable,
      component,
      resolvedAttributeType,
      stationId,
      variableKey,
      attributeValue,
      variableMetadata
    )
  }
}
