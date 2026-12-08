// Copyright Jerome Benoit. 2021-2025. All Rights Reserved.

/**
 * @file Coherent MeterValue emission (phase families, emit order, units).
 * @description Assembles an OCPP {@link MeterValue} from a single
 *   {@link CoherentSample} produced by
 *   {@link ./CoherentSampleComputer.computeCoherentSample}.
 *
 * Two axes of ordering:
 * - Across measurands: `SoC → Voltage → Power → Current → Energy`
 *   (mirrors the `getSampledValueTemplate` path so downstream consumers
 *   relying on OCPP MeterValue ordering keep working).
 * - Within a measurand with multiple phase-qualified templates: no-phase
 *   first, then `L1/L1-N → L2/L2-N → L3/L3-N → L1-L2 → L2-L3 → L3-L1 → N`.
 *
 * Unsupported physical `(measurand, phase)` combinations are logged and
 * skipped; enabled non-physical templates with finite fixed values are emitted.
 * Only measurands enabled by the caller-resolved allow-list are included.
 * The energy register is advanced unconditionally by the caller through
 * {@link ./CoherentSampleComputer.advanceTransactionEnergyRegister} independent of
 * whether the Energy measurand is emitted.
 */

import type { CoherentSession, ICoherentContext } from './types.js'

import {
  type ConnectorStatus,
  CurrentType,
  type MeterValue,
  MeterValueContext,
  MeterValueLocation,
  MeterValueMeasurand,
  MeterValuePhase,
  MeterValueUnit,
  OCPP16MeterValueFormat,
  OCPP16MeterValueMeasurand,
  OCPP20MeasurandEnumType,
  OCPPVersion,
  type SampledValue,
  type SampledValueTemplate,
} from '../../types/index.js'
import {
  Constants,
  getRandomFloatFluctuatedRounded,
  isEmpty,
  isNotEmptyArray,
  isNotEmptyString,
  logger,
  roundTo,
} from '../../utils/index.js'
import {
  advanceConnectorEnergyRegister,
  advanceStationEnergyRegister,
  advanceTransactionEnergyRegister,
  type CoherentSample,
  computeCoherentSampleAtTime,
  type ComputeSampleOptions,
  consumePendingSharedEnergy,
  getCoherentSampleSnapshot,
  recordPendingSharedEnergy,
  ROUNDING_SCALE,
} from './CoherentSampleComputer.js'
import {
  buildSampledValueFamilyKey,
  canonicalizeCustomData,
  resolveLinePhaseIndex,
  resolveMeterValueUnitDivider,
} from './MeterValueUtils.js'
import {
  recordTransactionIntervalEmission,
  resolveInletToOutputEfficiency,
  truncateTransactionIntervalValue,
} from './TransactionIntervalUtils.js'

const moduleName = 'CoherentMeterValueBuilder'

/**
 * Signature of the versioned SampledValue builder returned by the
 * OCPP-version dispatcher in {@link ../ocpp/OCPPServiceUtils.buildMeterValue}.
 * Kept structurally compatible so a coherent generator can emit SampledValues
 * in either OCPP 1.6 or 2.0 formats without knowing the version.
 */
export type BuildVersionedSampledValue = (
  sampledValueTemplate: SampledValueTemplate,
  value: number,
  context?: MeterValueContext,
  phase?: MeterValuePhase
) => SampledValue

/**
 * Phase family classifier lookup for coherent emission. `satisfies Record<...>`
 * gates compile-time exhaustiveness so a new `MeterValuePhase` value fails
 * compile until classified. `Aggregate` is applied when `phase` is `undefined`
 * (the sentinel handled by `phaseFamily` outside the table).
 * - `LineToNeutral`: bare `L1`/`L2`/`L3` and `L1-N`/`L2-N`/`L3-N`
 *   (line-current or phase-voltage measurements).
 * - `LineToLine`: `L1-L2`/`L2-L3`/`L3-L1` (line-to-line voltage; not
 *   defined for current or power in the coherent model).
 * - `Neutral`: `N` (physically 0 for balanced 3-phase Y).
 */
const PHASE_FAMILY = {
  [MeterValuePhase.L1]: 'LineToNeutral',
  [MeterValuePhase.L1_L2]: 'LineToLine',
  [MeterValuePhase.L1_N]: 'LineToNeutral',
  [MeterValuePhase.L2]: 'LineToNeutral',
  [MeterValuePhase.L2_L3]: 'LineToLine',
  [MeterValuePhase.L2_N]: 'LineToNeutral',
  [MeterValuePhase.L3]: 'LineToNeutral',
  [MeterValuePhase.L3_L1]: 'LineToLine',
  [MeterValuePhase.L3_N]: 'LineToNeutral',
  [MeterValuePhase.N]: 'Neutral',
} as const satisfies Record<MeterValuePhase, 'LineToLine' | 'LineToNeutral' | 'Neutral'>

const phaseFamily = (
  phase: MeterValuePhase | undefined
): 'Aggregate' | 'LineToLine' | 'LineToNeutral' | 'Neutral' | 'Unsupported' => {
  if (phase == null) return 'Aggregate'
  const configuredFamily = (
    PHASE_FAMILY as Partial<Record<string, 'LineToLine' | 'LineToNeutral' | 'Neutral'>>
  )[phase]
  return configuredFamily ?? 'Unsupported'
}

type PhaseFamily = 'Aggregate' | 'LineToLine' | 'LineToNeutral' | 'Neutral' | 'Unsupported'

/**
 * Emit order across measurands, mirroring the `getSampledValueTemplate`
 * path (SoC → Voltage → Power → Current → Energy). Preserved so downstream
 * consumers relying on OCPP MeterValue ordering keep working.
 */
const MEASURAND_EMIT_ORDER = [
  MeterValueMeasurand.STATE_OF_CHARGE,
  MeterValueMeasurand.VOLTAGE,
  MeterValueMeasurand.POWER_ACTIVE_IMPORT,
  MeterValueMeasurand.CURRENT_IMPORT,
  MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL,
  MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
] as const satisfies readonly MeterValueMeasurand[]

const PHYSICAL_MEASURANDS: ReadonlySet<MeterValueMeasurand> = new Set(MEASURAND_EMIT_ORDER)

const isMeasurandEnabled = (
  enabledMeasurands: ReadonlySet<MeterValueMeasurand> | undefined,
  measurand: MeterValueMeasurand
): boolean => enabledMeasurands == null || enabledMeasurands.has(measurand)

/**
 * Within-measurand phase order for deterministic per-phase emission:
 * no-phase → L1/L1-N → L2/L2-N → L3/L3-N → L1-L2 → L2-L3 → L3-L1 → N.
 * Lower rank emits first. `satisfies Record<...>` gates exhaustiveness
 * so a new `MeterValuePhase` value fails compile until ranked.
 */
const PHASE_RANK = {
  [MeterValuePhase.L1]: 1,
  [MeterValuePhase.L1_L2]: 4,
  [MeterValuePhase.L1_N]: 1,
  [MeterValuePhase.L2]: 2,
  [MeterValuePhase.L2_L3]: 5,
  [MeterValuePhase.L2_N]: 2,
  [MeterValuePhase.L3]: 3,
  [MeterValuePhase.L3_L1]: 6,
  [MeterValuePhase.L3_N]: 3,
  [MeterValuePhase.N]: 7,
} as const satisfies Record<MeterValuePhase, number>

/**
 * Groups templates by measurand and sorts each bucket by phase rank.
 * Templates without an explicit `measurand` default to
 * `Energy.Active.Import.Register`, mirroring the existing convention.
 * @param templates - Templates configured on the connector (or `undefined`).
 * @returns Grouped, phase-ordered templates.
 */
const groupTemplatesByMeasurand = (
  templates: SampledValueTemplate[] | undefined
): Map<MeterValueMeasurand, SampledValueTemplate[]> => {
  const groups = Map.groupBy(
    templates ?? [],
    t => t.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
  )
  for (const bucket of groups.values()) {
    bucket.sort(
      (a, b) =>
        (a.phase == null ? 0 : PHASE_RANK[a.phase]) - (b.phase == null ? 0 : PHASE_RANK[b.phase])
    )
  }
  return groups
}

const isLineToNeutralTemplate = (t: SampledValueTemplate): boolean =>
  phaseFamily(t.phase) === 'LineToNeutral'

const energyIntervalFallbackIdentity = (
  template: SampledValueTemplate,
  context: MeterValueContext | undefined,
  ocppVersion: OCPPVersion | undefined
): string =>
  JSON.stringify([
    template.phase,
    template.location ?? MeterValueLocation.OUTLET,
    ocppVersion === OCPPVersion.VERSION_16
      ? (template.unit ?? MeterValueUnit.WATT_HOUR)
      : (template.unitOfMeasure?.unit ?? template.unit ?? MeterValueUnit.WATT_HOUR),
    ocppVersion === OCPPVersion.VERSION_16 ? 0 : (template.unitOfMeasure?.multiplier ?? 0),
    context ?? template.context ?? MeterValueContext.SAMPLE_PERIODIC,
    ocppVersion === OCPPVersion.VERSION_16
      ? (template.format ?? OCPP16MeterValueFormat.RAW)
      : [
          canonicalizeCustomData(template.customData),
          canonicalizeCustomData(template.unitOfMeasure?.customData),
        ],
  ])

const templateFamilyKey = (
  template: SampledValueTemplate,
  context: MeterValueContext | undefined
): string =>
  buildSampledValueFamilyKey({
    context: context ?? template.context ?? MeterValueContext.SAMPLE_PERIODIC,
    customData: template.customData,
    location: template.location ?? MeterValueLocation.OUTLET,
    measurand: template.measurand ?? MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
    unit: template.unitOfMeasure?.unit ?? template.unit ?? MeterValueUnit.WATT_HOUR,
    unitCustomData: template.unitOfMeasure?.customData,
    unitMultiplier: template.unitOfMeasure?.multiplier,
  })

/**
 * Applies the OCPP 2.0.1 `SampledDataCtrlr.RegisterValuesWithoutPhases`
 * suppression to the `Energy.Active.Import.Register` bucket in-place.
 * Groups templates by effective emitted OCPP 2.0 identity: caller-resolved
 * context, default-resolved location/unit, measurand, and canonical customData.
 * Source-only `format` is omitted because OCPP 2.0 does not emit it. Within
 * each family, per-phase L-N templates are filtered out (avoiding "unsupported combination"
 * warnings for a configured skip). If a family has per-phase L-N
 * templates but no aggregate template, an aggregate is synthesized
 * from the first suppressed per-phase L-N of that family (phase
 * cleared, other identity fields inherited via shallow spread), so
 * the spec-mandated total is reported per family. Result is re-sorted
 * by `PHASE_RANK` to preserve stable emit order. No-op when the
 * measurand bucket is absent or has no per-phase L-N templates.
 * @param groups - Grouped templates map (mutated in-place).
 * @param context - Caller-selected context that overrides template context.
 */
const applyRegisterValuesWithoutPhases = (
  groups: Map<MeterValueMeasurand, SampledValueTemplate[]>,
  context: MeterValueContext | undefined
): void => {
  const bucket = groups.get(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER)
  if (bucket == null) return
  if (!bucket.some(isLineToNeutralTemplate)) return
  const surviving: SampledValueTemplate[] = []
  for (const family of Map.groupBy(bucket, template =>
    templateFamilyKey(template, context)
  ).values()) {
    const perPhaseLN = family.filter(isLineToNeutralTemplate)
    if (isEmpty(perPhaseLN)) {
      surviving.push(...family)
      continue
    }
    const nonLN = family.filter(t => !isLineToNeutralTemplate(t))
    if (nonLN.some(t => t.phase == null)) {
      surviving.push(...nonLN)
    } else {
      // Synthesize family aggregate from first suppressed per-phase L-N:
      // unit / measurand / location / context / format inherit via shallow
      // spread; phase cleared so the aggregate branch of
      // `resolvePhasedValue` emits the total register for this family.
      surviving.push({ ...perPhaseLN[0], phase: undefined }, ...nonLN)
    }
  }
  surviving.sort(
    (a, b) =>
      (a.phase == null ? 0 : PHASE_RANK[a.phase]) - (b.phase == null ? 0 : PHASE_RANK[b.phase])
  )
  groups.set(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER, surviving)
}

/**
 * Synthesizes `Energy.Active.Import.Interval` templates from the
 * `Energy.Active.Import.Register` bucket when the interval measurand is
 * enabled but has no explicit template of matching identity: each register
 * template whose emitted identity has no interval counterpart is re-tagged
 * as an interval template and appended to the interval bucket. No-op when
 * the interval measurand is not enabled or every register template already
 * has an interval counterpart.
 * @param groups - Grouped templates map (mutated in-place).
 * @param enabledMeasurands - Configured measurand allow-list.
 * @param context - Caller-selected context that overrides template context.
 * @param ocppVersion - Station OCPP version (identity resolution).
 */
const applyEnergyIntervalFallbacks = (
  groups: Map<MeterValueMeasurand, SampledValueTemplate[]>,
  enabledMeasurands: ReadonlySet<MeterValueMeasurand> | undefined,
  context: MeterValueContext | undefined,
  ocppVersion: OCPPVersion | undefined
): void => {
  if (enabledMeasurands?.has(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL) !== true) return
  const intervalMeasurand =
    ocppVersion === OCPPVersion.VERSION_16
      ? OCPP16MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
      : OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL
  const intervalTemplates =
    groups.get(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL) ?? []
  const intervalTemplateIdentities = new Set(
    intervalTemplates.map(template =>
      energyIntervalFallbackIdentity(template, context, ocppVersion)
    )
  )
  const intervalFallbacks = (
    groups.get(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER) ?? []
  )
    .filter(template => {
      const intervalTemplate = {
        ...template,
        measurand: intervalMeasurand,
      }
      return !intervalTemplateIdentities.has(
        energyIntervalFallbackIdentity(intervalTemplate, context, ocppVersion)
      )
    })
    .map(template => ({
      ...template,
      measurand: intervalMeasurand,
    }))
  if (isNotEmptyArray(intervalFallbacks)) {
    groups.set(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL, [
      ...intervalTemplates,
      ...intervalFallbacks,
    ])
  }
}

interface PhasedValueOptions {
  connectorStatus: ConnectorStatus
  currentType: CurrentType
  energyIntervalWhOverride?: number
  energyRegisterWhOverride?: number
  numberOfPhases: number
}

/**
 * Whether the phase family is physically unsupported for the connector
 * topology: unknown phase, line-to-neutral phases on a non-AC connector or
 * with an unresolvable/out-of-range line index, or neutral on a non-AC
 * connector.
 * @param family - Phase family.
 * @param phase - Template phase (line index resolution).
 * @param currentType - Connector current topology.
 * @param numberOfPhases - Session phase count.
 * @returns Whether the family is unsupported for the topology.
 */
const isUnsupportedPhasedFamily = (
  family: PhaseFamily,
  phase: MeterValuePhase | undefined,
  currentType: CurrentType,
  numberOfPhases: number
): boolean => {
  if (family === 'Unsupported') return true
  if (family === 'Neutral' && currentType !== CurrentType.AC) return true
  if (family === 'LineToNeutral') {
    const linePhaseIndex = resolveLinePhaseIndex(phase)
    if (
      currentType !== CurrentType.AC ||
      linePhaseIndex == null ||
      linePhaseIndex > numberOfPhases
    ) {
      return true
    }
  }
  return false
}

const resolveCurrentImportValue = (
  family: PhaseFamily,
  sample: CoherentSample
): number | undefined => {
  if (family === 'LineToLine') return undefined
  if (family === 'Neutral') return 0
  return sample.currentA
}

const resolveEnergyIntervalValue = (
  family: PhaseFamily,
  sample: CoherentSample,
  options: PhasedValueOptions
): number | undefined => {
  const { energyIntervalWhOverride, numberOfPhases } = options
  if (family === 'LineToLine' || family === 'Neutral') return undefined
  if (family === 'LineToNeutral') {
    if (numberOfPhases <= 0) return undefined
    return (energyIntervalWhOverride ?? sample.deltaEnergyWh) / numberOfPhases
  }
  return energyIntervalWhOverride ?? sample.deltaEnergyWh
}

const resolveEnergyRegisterValue = (
  family: PhaseFamily,
  options: PhasedValueOptions
): number | undefined => {
  const { connectorStatus, energyRegisterWhOverride, numberOfPhases } = options
  if (family === 'LineToLine' || family === 'Neutral') return undefined
  const register = Math.max(
    0,
    energyRegisterWhOverride ?? connectorStatus.energyActiveImportRegisterValue ?? 0
  )
  if (family === 'LineToNeutral') {
    if (numberOfPhases <= 0) return undefined
    return register / numberOfPhases
  }
  return register
}

const resolvePowerActiveImportValue = (
  family: PhaseFamily,
  sample: CoherentSample,
  options: PhasedValueOptions
): number | undefined => {
  const { numberOfPhases } = options
  if (family === 'LineToLine' || family === 'Neutral') return undefined
  if (family === 'LineToNeutral') {
    if (numberOfPhases <= 0) return undefined
    return sample.powerW / numberOfPhases
  }
  return sample.powerW
}

const resolveStateOfChargeValue = (
  family: PhaseFamily,
  sample: CoherentSample
): number | undefined => {
  if (family !== 'Aggregate') return undefined
  return sample.socPercent
}

const resolveVoltageValue = (
  family: PhaseFamily,
  sample: CoherentSample,
  options: PhasedValueOptions
): number | undefined => {
  const { numberOfPhases } = options
  if (family === 'Neutral') return 0
  if (family === 'LineToLine') {
    if (numberOfPhases !== 3) return undefined
    return Math.sqrt(3) * sample.voltageV
  }
  return sample.voltageV
}

/**
 * Resolves the exact physical value to emit for a template given the
 * coherent sample. Returns `undefined` for unsupported `(measurand, phase)`
 * pairs so the caller can log-and-skip. Rounding is deferred to the emit
 * site so unit-conversion divisions round once.
 *
 * Per-phase resolution (balanced 3-phase Y assumption):
 * - Voltage: L-N ⇒ `sample.voltageV`; L-L ⇒ `sqrt(3) * sample.voltageV`
 *   when `numberOfPhases === 3` (L-L is defined only for balanced
 *   3-phase AC; skipped for any other phase count); N ⇒ 0.
 * - Power.Active.Import: aggregate ⇒ total P; L-N ⇒ `P / phases`;
 *   L-L undefined; N undefined (neutral carries no active power in
 *   balanced 3-φ Y).
 * - Current.Import: any line phase ⇒ `sample.currentA` (line current);
 *   L-L undefined; N ⇒ 0 (balanced 3-φ Y neutral current is zero).
 * - SoC: aggregate scalar; phase-qualified templates rejected.
 * - Energy.Active.Import.Register: aggregate ⇒ total register; L-N ⇒
 *   `register / phases` (per-phase energy contribution under balanced
 *   3-φ Y; Σ across all L-N templates equals the aggregate register
 *   within emit-unit rounding granularity - Wh: ≤ phases · 0.005 Wh;
 *   kWh: ≤ phases · 5 Wh); L-L undefined; N undefined. OCPP 2.0.1
 *   `SampledDataCtrlr.RegisterValuesWithoutPhases` suppression is
 *   applied at the bucket level in {@link buildCoherentMeterValue}
 *   before this function is called; L-N templates for
 *   `Energy.Active.Import.Register` are filtered out at that boundary
 *   when the flag is set, and an aggregate template is synthesized if
 *   the connector only configures per-phase templates.
 * @param measurand - Target measurand.
 * @param phase - Template `phase` field (may be `undefined`).
 * @param sample - Coherent sample (source of aggregate values).
 * @param options - Snapshot-related knobs.
 * @param options.numberOfPhases - Session phase count.
 * @param options.currentType - Session current topology.
 * @param options.connectorStatus - Connector status (for the energy register).
 * @param options.energyRegisterWhOverride - Explicit register selected by caller semantics.
 * @param options.energyIntervalWhOverride - Transaction interval energy selected by caller semantics.
 * @returns Value to emit, or `undefined` if the combination is unsupported.
 *
 * Supported measurands: `Current.Import`, `Energy.Active.Import.Interval`,
 * `Energy.Active.Import.Register`, `Power.Active.Import`, `SoC`, `Voltage`. Other OCPP-defined measurands
 * (notably `Power.Factor`, `Power.Reactive.Import`, `Frequency`,
 * `Temperature`) return `undefined` so the emission path logs and skips
 * the template. `EvProfile.powerFactor` scales the AC current/power chain
 * but is NOT emitted as a `Power.Factor` measurand; templates configuring
 * these unsupported measurands under coherent mode are skipped with a
 * warning in `buildCoherentMeterValue`.
 */
const resolvePhasedValue = (
  measurand: MeterValueMeasurand,
  phase: MeterValuePhase | undefined,
  sample: CoherentSample,
  options: PhasedValueOptions
): number | undefined => {
  const family = phaseFamily(phase)
  if (isUnsupportedPhasedFamily(family, phase, options.currentType, options.numberOfPhases)) {
    return undefined
  }
  switch (measurand) {
    case MeterValueMeasurand.CURRENT_IMPORT:
      return resolveCurrentImportValue(family, sample)
    case MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL:
      return resolveEnergyIntervalValue(family, sample, options)
    case MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER:
      return resolveEnergyRegisterValue(family, options)
    case MeterValueMeasurand.POWER_ACTIVE_IMPORT:
      return resolvePowerActiveImportValue(family, sample, options)
    case MeterValueMeasurand.STATE_OF_CHARGE:
      return resolveStateOfChargeValue(family, sample)
    case MeterValueMeasurand.VOLTAGE:
      return resolveVoltageValue(family, sample, options)
    default:
      return undefined
  }
}

/**
 * Resolves `MeterValues` templates for a connector. EVSE-level
 * `MeterValues` (when defined and non-empty) override connector-level
 * definitions for every connector under that EVSE; connector-level
 * `MeterValues` are used when the connector is not grouped under an
 * EVSE (flat `Connectors` map station layout) or when the EVSE-level
 * array is undefined or empty.
 *
 * NOTE: Unlike
 * {@link ../ocpp/OCPPServiceUtils.getSampledValueTemplate}, this does
 * NOT aggregate `MeterValues` across sibling connectors under the
 * same EVSE when EVSE-level `MeterValues` is undefined or empty. The
 * coherent path emits templates from exactly one source (EVSE-level
 * when non-empty, otherwise the queried connector), keeping
 * per-connector template ownership isolated; the random/fixed path's
 * cross-connector aggregation is intentionally not replicated.
 * @param context - Charging-station context.
 * @param connectorId - Connector identifier.
 * @param connectorStatusOverride - Exact connector state when connector ids are EVSE-local.
 * @param evseIdOverride - Exact EVSE id when connector ids are EVSE-local.
 * @returns Templates or `undefined`.
 */
const resolveTemplates = (
  context: ICoherentContext,
  connectorId: number,
  connectorStatusOverride?: ConnectorStatus,
  evseIdOverride?: number
): SampledValueTemplate[] | undefined => {
  const evseId = evseIdOverride ?? context.getEvseIdByConnectorId(connectorId)
  if (evseId != null) {
    const evseTemplates = context.getEvseStatus(evseId)?.MeterValues
    if (isNotEmptyArray(evseTemplates)) return evseTemplates
  }
  return (connectorStatusOverride ?? context.getConnectorStatus(connectorId))?.MeterValues
}

/**
 * Projects an output-side physical value onto a configured meter location.
 * DC Inlet samples include conversion loss; Outlet and default-location samples
 * remain connector output-side. EVSE 0 already stores input-side values.
 * @param context - Charging-station context.
 * @param currentType - Connector output current type.
 * @param evseId - Effective EVSE identifier.
 * @param template - Meter template being emitted.
 * @param outputValue - Physical output-side value.
 * @returns Value on the template's physical side.
 */
const projectDcOutputValue = (
  context: ICoherentContext,
  currentType: CurrentType,
  evseId: number | undefined,
  template: SampledValueTemplate,
  outputValue: number
): number => {
  if (
    currentType !== CurrentType.DC ||
    evseId === 0 ||
    template.location !== MeterValueLocation.INLET
  ) {
    return outputValue
  }
  const configuredEfficiency = context.stationInfo?.conversionEfficiency ?? 1
  return outputValue / (configuredEfficiency > 0 ? configuredEfficiency : 1)
}

const projectEnergyRegisterWh = (
  context: ICoherentContext,
  currentType: CurrentType,
  evseId: number | undefined,
  template: SampledValueTemplate,
  connectorStatus: ConnectorStatus,
  energyRegisterWhOverride?: number
): number =>
  projectDcOutputValue(
    context,
    currentType,
    evseId,
    template,
    Math.max(0, energyRegisterWhOverride ?? connectorStatus.energyActiveImportRegisterValue ?? 0)
  )

/**
 * Connector/sample state shared by the physical-template emission helpers.
 * `context` is the charging-station context; `meterValueContext` is the
 * optional OCPP MeterValue reading context.
 */
interface EmissionContext {
  connectorStatus: ConnectorStatus
  context: ICoherentContext
  currentType: CurrentType
  enabledMeasurands?: ReadonlySet<MeterValueMeasurand>
  energyIntervalWhOverride?: number
  energyRegisterWhOverride?: number
  evseId: number | undefined
  meterValueContext?: MeterValueContext
  numberOfPhases: number
}

/**
 * Resolves, projects, and scales one physical template's value, or
 * `undefined` when the combination is unsupported (the caller skips the
 * template). DC inlet current/voltage templates are excluded on DC
 * connectors; power and interval values are projected onto the template's
 * physical side; rounding happens once here so unit-conversion divisions
 * round a single time.
 * @param measurand - Target measurand.
 * @param template - Template being emitted.
 * @param sample - Coherent sample (source of aggregate values).
 * @param buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param emission - Connector/sample state (see {@link EmissionContext}).
 * @returns The sampled value, or `undefined` when the combination is unsupported.
 */
const resolvePhysicalTemplateSampledValue = (
  measurand: MeterValueMeasurand,
  template: SampledValueTemplate,
  sample: CoherentSample,
  buildVersionedSampledValue: BuildVersionedSampledValue,
  emission: EmissionContext
): SampledValue | undefined => {
  const {
    connectorStatus,
    context,
    currentType,
    energyIntervalWhOverride,
    energyRegisterWhOverride,
    evseId,
    meterValueContext,
    numberOfPhases,
  } = emission
  if (
    currentType === CurrentType.DC &&
    evseId !== 0 &&
    template.location === MeterValueLocation.INLET &&
    (measurand === MeterValueMeasurand.CURRENT_IMPORT ||
      measurand === MeterValueMeasurand.VOLTAGE)
  ) {
    return undefined
  }
  const templateEnergyRegisterWh =
    measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      ? projectEnergyRegisterWh(
        context,
        currentType,
        evseId,
        template,
        connectorStatus,
        energyRegisterWhOverride
      )
      : undefined
  const raw = resolvePhasedValue(measurand, template.phase, sample, {
    connectorStatus,
    currentType,
    energyIntervalWhOverride,
    energyRegisterWhOverride: templateEnergyRegisterWh,
    numberOfPhases,
  })
  if (raw == null) {
    logger.warn(
      `${context.logPrefix()} ${moduleName}.resolvePhysicalTemplateSampledValue: unsupported (${measurand}, phase=${String(template.phase)}) - template skipped`
    )
    return undefined
  }
  const physicalValue =
    measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT ||
    measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
      ? projectDcOutputValue(context, currentType, evseId, template, raw)
      : raw
  const unitDivider = resolveMeterValueUnitDivider(measurand, template.unit)
  const scaled =
    measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
      ? truncateTransactionIntervalValue(physicalValue / unitDivider)
      : roundTo(physicalValue / unitDivider, ROUNDING_SCALE)
  return buildVersionedSampledValue(template, scaled, meterValueContext)
}

/**
 * Resolves one fixed (non-physical) template's configured value with
 * fluctuation applied, or `undefined` when the configured value is absent
 * or non-finite (the caller skips the template).
 * @param measurand - Target measurand.
 * @param template - Template being emitted.
 * @param buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param emission - Connector/sample state (see {@link EmissionContext}).
 * @returns The sampled value, or `undefined` when the configured value is absent or non-finite.
 */
const resolveFixedTemplateSampledValue = (
  measurand: MeterValueMeasurand,
  template: SampledValueTemplate,
  buildVersionedSampledValue: BuildVersionedSampledValue,
  emission: EmissionContext
): SampledValue | undefined => {
  const { context, meterValueContext } = emission
  if (!isNotEmptyString(template.value)) {
    logger.warn(
      `${context.logPrefix()} ${moduleName}.resolveFixedTemplateSampledValue: unsupported dynamic (${measurand}, phase=${String(template.phase)}) - template skipped`
    )
    return undefined
  }
  const configuredValue = Number(template.value)
  if (!Number.isFinite(configuredValue)) {
    logger.warn(
      `${context.logPrefix()} ${moduleName}.resolveFixedTemplateSampledValue: non-finite fixed (${measurand}, phase=${String(template.phase)}) - template skipped`
    )
    return undefined
  }
  const value = getRandomFloatFluctuatedRounded(
    configuredValue,
    template.fluctuationPercent ?? Constants.DEFAULT_FLUCTUATION_PERCENT
  )
  return buildVersionedSampledValue(template, value, meterValueContext, template.phase)
}

/**
 * Appends physical-template sampled values in measurand/phase emit order.
 * @param sampledValue - Accumulator (mutated in-place).
 * @param groups - Grouped templates map.
 * @param sample - Coherent sample.
 * @param buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param emission - Connector/sample state (see {@link EmissionContext}).
 */
const appendPhysicalSampledValues = (
  sampledValue: SampledValue[],
  groups: Map<MeterValueMeasurand, SampledValueTemplate[]>,
  sample: CoherentSample,
  buildVersionedSampledValue: BuildVersionedSampledValue,
  emission: EmissionContext
): void => {
  for (const measurand of MEASURAND_EMIT_ORDER) {
    if (!isMeasurandEnabled(emission.enabledMeasurands, measurand)) continue
    const bucket = groups.get(measurand)
    if (bucket == null) continue
    for (const template of bucket) {
      const value = resolvePhysicalTemplateSampledValue(
        measurand,
        template,
        sample,
        buildVersionedSampledValue,
        emission
      )
      if (value != null) sampledValue.push(value)
    }
  }
}

/**
 * Appends fixed (non-physical) template sampled values in group order.
 * @param sampledValue - Accumulator (mutated in-place).
 * @param groups - Grouped templates map.
 * @param buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param emission - Connector/sample state (see {@link EmissionContext}).
 */
const appendFixedSampledValues = (
  sampledValue: SampledValue[],
  groups: Map<MeterValueMeasurand, SampledValueTemplate[]>,
  buildVersionedSampledValue: BuildVersionedSampledValue,
  emission: EmissionContext
): void => {
  for (const [measurand, bucket] of groups) {
    if (
      PHYSICAL_MEASURANDS.has(measurand) ||
      !isMeasurandEnabled(emission.enabledMeasurands, measurand)
    ) {
      continue
    }
    for (const template of bucket) {
      const value = resolveFixedTemplateSampledValue(
        measurand,
        template,
        buildVersionedSampledValue,
        emission
      )
      if (value != null) sampledValue.push(value)
    }
  }
}

/**
 * Projects a coherent physical sample onto every configured template.
 * @param context - Charging-station context.
 * @param connectorId - Source connector identifier.
 * @param numberOfPhases - Physical phase count.
 * @param currentType - Physical current topology.
 * @param buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param sample - Already computed physical sample.
 * @param options - Projection knobs.
 * @param options.context - Optional MeterValue reading context.
 * @param options.enabledMeasurands - Optional configured measurand allow-list.
 * @param options.registerValuesWithoutPhases - Whether phased energy-register values are suppressed.
 * @param options.timestamp - Shared MeterValue/signature timestamp.
 * @param options.connectorStatusOverride - Exact connector state when connector ids are EVSE-local.
 * @param options.evseIdOverride - Exact EVSE id when connector ids are EVSE-local.
 * @param options.energyRegisterWhOverride - Explicit register selected by caller semantics.
 * @param options.energyIntervalWhOverride - Transaction interval energy already committed by a peer.
 * @returns MeterValue projected in stable measurand/template order.
 */
const serializeCoherentMeterValue = (
  context: ICoherentContext,
  connectorId: number,
  numberOfPhases: number,
  currentType: CurrentType,
  buildVersionedSampledValue: BuildVersionedSampledValue,
  sample: CoherentSample,
  options: {
    connectorStatusOverride?: ConnectorStatus
    context?: MeterValueContext
    enabledMeasurands?: ReadonlySet<MeterValueMeasurand>
    energyIntervalWhOverride?: number
    energyRegisterWhOverride?: number
    evseIdOverride?: number
    registerValuesWithoutPhases?: boolean
    timestamp?: Date
  } = {}
): MeterValue => {
  const {
    connectorStatusOverride,
    context: mvContext,
    enabledMeasurands,
    energyIntervalWhOverride,
    energyRegisterWhOverride,
    evseIdOverride,
    registerValuesWithoutPhases,
    timestamp = new Date(),
  } = options
  const connectorStatus = connectorStatusOverride ?? context.getConnectorStatus(connectorId)
  if (connectorStatus == null) {
    return { sampledValue: [], timestamp: new Date() }
  }
  const templates = resolveTemplates(context, connectorId, connectorStatus, evseIdOverride)
  const groups = groupTemplatesByMeasurand(templates)
  applyEnergyIntervalFallbacks(
    groups,
    enabledMeasurands,
    mvContext,
    context.stationInfo?.ocppVersion
  )
  if (registerValuesWithoutPhases === true) {
    applyRegisterValuesWithoutPhases(groups, mvContext)
  }
  const sampledValue: SampledValue[] = []
  const emission: EmissionContext = {
    connectorStatus,
    context,
    currentType,
    enabledMeasurands,
    energyIntervalWhOverride,
    energyRegisterWhOverride,
    evseId: evseIdOverride ?? context.getEvseIdByConnectorId(connectorId),
    meterValueContext: mvContext,
    numberOfPhases,
  }
  appendPhysicalSampledValues(sampledValue, groups, sample, buildVersionedSampledValue, emission)
  appendFixedSampledValues(sampledValue, groups, buildVersionedSampledValue, emission)
  return { sampledValue, timestamp } as MeterValue
}

/**
 * Computes, commits, and serializes one coherent physical sample.
 * @param context - Charging-station context.
 * @param session - Active coherent session.
 * @param buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options - Sample-computation knobs (see {@link ComputeSampleOptions}).
 * @param commitOptions - Accrual/projection knobs.
 * @param commitOptions.commitEnergyRegisters - Accrue the connector/station energy registers with the already-committed shared energy before serialization (otherwise record pending shared energy).
 * @param commitOptions.connectorStatusOverride - Exact connector state when connector ids are EVSE-local.
 * @param commitOptions.context - Optional MeterValue reading context.
 * @param commitOptions.deferEnergyInterval - Skip the interval-emission record and leave the baseline for a later emission; does not defer the transaction-register accrual.
 * @param commitOptions.enabledMeasurands - Optional configured measurand allow-list.
 * @param commitOptions.evseIdOverride - Exact EVSE id when connector ids are EVSE-local.
 * @param commitOptions.explicitEnergyRegisterWhOverride - Base value for the emitted register; it is advanced by the committed shared energy.
 * @param commitOptions.intervalBaselineKey - Configuration-scoped interval baseline key.
 * @param commitOptions.registerValuesWithoutPhases - Suppress phased energy-register values.
 * @param commitOptions.timestamp - Shared MeterValue/signature timestamp.
 * @param commitOptions.useTransactionEnergyRegister - Select the transaction energy register value for the projection (does not change the accrual branch).
 * @returns MeterValue projected in stable measurand/template order.
 */
export const buildCoherentMeterValue = (
  context: ICoherentContext,
  session: CoherentSession,
  buildVersionedSampledValue: BuildVersionedSampledValue,
  options: ComputeSampleOptions,
  commitOptions: {
    commitEnergyRegisters?: boolean
    connectorStatusOverride?: ConnectorStatus
    context?: MeterValueContext
    deferEnergyInterval?: boolean
    enabledMeasurands?: ReadonlySet<MeterValueMeasurand>
    evseIdOverride?: number
    explicitEnergyRegisterWhOverride?: number
    intervalBaselineKey?: string
    registerValuesWithoutPhases?: boolean
    timestamp?: Date
    useTransactionEnergyRegister?: boolean
  } = {}
): MeterValue => {
  const {
    commitEnergyRegisters = true,
    connectorStatusOverride,
    context: mvContext,
    deferEnergyInterval = false,
    enabledMeasurands,
    evseIdOverride,
    explicitEnergyRegisterWhOverride,
    intervalBaselineKey = 'default',
    registerValuesWithoutPhases,
    timestamp = new Date(),
    useTransactionEnergyRegister = false,
  } = commitOptions
  const connectorStatus =
    connectorStatusOverride ?? context.getConnectorStatus(session.connectorId, session.evseId)
  if (connectorStatus == null) {
    logger.warn(
      `${context.logPrefix()} ${moduleName}.buildCoherentMeterValue: missing connector ${session.connectorId.toString()} for transaction ${String(session.transactionId)}`
    )
    return { sampledValue: [], timestamp: new Date() }
  }
  const snapshotOnly = mvContext === MeterValueContext.TRANSACTION_BEGIN
  const intervalBaseline =
    connectorStatus.transactionEnergyActiveImportIntervalBaselines?.[intervalBaselineKey] ?? 0
  const carriedIntervalEnergy =
    connectorStatus.transactionEnergyActiveImportIntervalCarry?.[intervalBaselineKey] ?? 0
  const sample = snapshotOnly
    ? getCoherentSampleSnapshot(context, connectorStatus, session)
    : computeCoherentSampleAtTime(context, connectorStatus, session, options, evseIdOverride)
  let committedSharedEnergyWh = 0
  if (!snapshotOnly) {
    advanceTransactionEnergyRegister(connectorStatus, sample.deltaEnergyWh)
    const previousEnergyUpdate = connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt
    if (previousEnergyUpdate == null || timestamp > previousEnergyUpdate) {
      connectorStatus.transactionEnergyActiveImportRegisterLastUpdatedAt = timestamp
    }
    if (commitEnergyRegisters) {
      committedSharedEnergyWh = consumePendingSharedEnergy(session, sample.deltaEnergyWh)
      advanceConnectorEnergyRegister(connectorStatus, committedSharedEnergyWh)
      advanceStationEnergyRegister(
        context,
        evseIdOverride ?? session.evseId ?? context.getEvseIdByConnectorId(session.connectorId),
        session.currentType,
        MeterValueLocation.OUTLET,
        committedSharedEnergyWh
      )
    } else {
      recordPendingSharedEnergy(session, sample.deltaEnergyWh)
    }
  }
  const transactionEnergyRegisterWhOverride = useTransactionEnergyRegister
    ? (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0)
    : undefined
  const energyRegisterWhOverride =
    explicitEnergyRegisterWhOverride != null
      ? explicitEnergyRegisterWhOverride + committedSharedEnergyWh
      : transactionEnergyRegisterWhOverride
  const intervalEnergyValue =
    Math.max(
      0,
      (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) - intervalBaseline
    ) + carriedIntervalEnergy
  const meterValue = serializeCoherentMeterValue(
    context,
    session.connectorId,
    session.numberOfPhases,
    session.currentType,
    buildVersionedSampledValue,
    sample,
    {
      connectorStatusOverride: connectorStatus,
      context: mvContext,
      enabledMeasurands,
      energyIntervalWhOverride: intervalEnergyValue,
      energyRegisterWhOverride,
      evseIdOverride,
      registerValuesWithoutPhases,
      timestamp,
    }
  )
  if (!snapshotOnly && !deferEnergyInterval) {
    const emitsIntervalEnergy = meterValue.sampledValue.some(
      sampledValue => sampledValue.measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL
    )
    if (emitsIntervalEnergy) {
      recordTransactionIntervalEmission(
        connectorStatus,
        meterValue,
        intervalBaselineKey,
        intervalEnergyValue,
        session.numberOfPhases,
        resolveInletToOutputEfficiency(
          session.currentType,
          context.stationInfo?.conversionEfficiency,
          evseIdOverride ?? session.evseId ?? context.getEvseIdByConnectorId(session.connectorId)
        )
      )
    }
  }
  return meterValue
}

/**
 * Serializes the last committed coherent state without consuming PRNG state,
 * advancing SoC, or changing energy registers.
 * @param context - Charging-station context.
 * @param session - Active coherent session.
 * @param buildVersionedSampledValue - OCPP-version sampled-value builder.
 * @param options - Snapshot projection knobs.
 * @param options.context - Optional MeterValue reading context.
 * @param options.enabledMeasurands - Optional configured measurand allow-list.
 * @param options.registerValuesWithoutPhases - Whether phased energy-register values are suppressed.
 * @param options.timestamp - Shared MeterValue/signature timestamp.
 * @param options.connectorStatusOverride - Exact connector state when connector ids are EVSE-local.
 * @param options.evseIdOverride - Exact EVSE id when connector ids are EVSE-local.
 * @param options.energyRegisterWhOverride - Explicit register selected by caller semantics.
 * @param options.intervalBaselineKey - Configuration-scoped interval baseline key.
 * @returns Snapshot MeterValue.
 */
export const buildCoherentMeterValueSnapshot = (
  context: ICoherentContext,
  session: CoherentSession,
  buildVersionedSampledValue: BuildVersionedSampledValue,
  options: {
    connectorStatusOverride?: ConnectorStatus
    context?: MeterValueContext
    enabledMeasurands?: ReadonlySet<MeterValueMeasurand>
    energyRegisterWhOverride?: number
    evseIdOverride?: number
    intervalBaselineKey?: string
    registerValuesWithoutPhases?: boolean
    timestamp?: Date
  } = {}
): MeterValue => {
  const {
    connectorStatusOverride,
    context: mvContext,
    enabledMeasurands,
    energyRegisterWhOverride,
    evseIdOverride,
    intervalBaselineKey = 'default',
    registerValuesWithoutPhases,
    timestamp = new Date(),
  } = options
  const connectorStatus =
    connectorStatusOverride ?? context.getConnectorStatus(session.connectorId, session.evseId)
  if (connectorStatus == null) {
    return { sampledValue: [], timestamp: new Date() }
  }
  return serializeCoherentMeterValue(
    context,
    session.connectorId,
    session.numberOfPhases,
    session.currentType,
    buildVersionedSampledValue,
    getCoherentSampleSnapshot(context, connectorStatus, session),
    {
      connectorStatusOverride: connectorStatus,
      context: mvContext,
      enabledMeasurands,
      energyIntervalWhOverride:
        Math.max(
          0,
          (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) -
            (connectorStatus.transactionEnergyActiveImportIntervalBaselines?.[
              intervalBaselineKey
            ] ?? 0)
        ) +
        (connectorStatus.transactionEnergyActiveImportIntervalCarry?.[intervalBaselineKey] ?? 0),
      energyRegisterWhOverride,
      evseIdOverride,
      registerValuesWithoutPhases,
      timestamp,
    }
  )
}
