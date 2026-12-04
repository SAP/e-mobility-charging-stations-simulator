/**
 * @file Tests for coherent MeterValues generation.
 * @description Verifies invariants (P=V·I·phases, ΔE=P·Δt/3.6e6, SoC monotone,
 *   saturation at 100 %), Wh/kWh unit conversion, energy-register ownership,
 *   and same-seed determinism across AC 1-phase, AC 3-phase, and DC modes.
 *   Cross-module tests spanning `CoherentSampleComputer` (physics),
 *   `CoherentMeterValueBuilder` (emission), `CoherentSession` (lifecycle),
 *   and `PRNG` (stream splitting).
 */

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import type {
  BuildVersionedSampledValue,
  CoherentSession,
  EvProfile,
  ICoherentContext,
} from '../../../src/charging-station/meter-values/index.js'
import type {
  ChargingStationInfo,
  ConnectorStatus,
  OCPP20SampledValue,
  SampledValueTemplate,
} from '../../../src/types/index.js'

import {
  computeCoherentSample,
  disposeCoherentSessionRuntime,
} from '../../../src/charging-station/meter-values/CoherentSampleComputer.js'
import {
  buildCoherentMeterValue,
  buildCoherentMeterValueSnapshot,
  createCoherentSession,
  resolveRootSeed,
} from '../../../src/charging-station/meter-values/index.js'
import { hashLabel } from '../../../src/charging-station/meter-values/PRNG.js'
import { buildOCPP16SampledValue } from '../../../src/charging-station/ocpp/1.6/OCPP16RequestBuilders.js'
import { buildOCPP20SampledValue } from '../../../src/charging-station/ocpp/2.0/OCPP20RequestBuilders.js'
import {
  AvailabilityType,
  CurrentType,
  isOCPP20SampledValue,
  MeterValueContext,
  MeterValueLocation,
  MeterValueMeasurand,
  MeterValuePhase,
  MeterValueUnit,
  OCPP16MeterValueFormat,
  OCPP20MeasurandEnumType,
  OCPPVersion,
  Voltage,
} from '../../../src/types/index.js'
import { standardCleanup } from '../../helpers/TestLifecycleHelpers.js'
import { TEST_METER_VALUES_INTERVAL_MS } from '../ChargingStationTestConstants.js'

const baseProfile: EvProfile = {
  batteryCapacityWh: 40000,
  chargingCurve: [
    { powerFraction: 1, socPercent: 0 },
    { powerFraction: 1, socPercent: 80 },
    { powerFraction: 0.2, socPercent: 100 },
  ],
  id: 'unit-ev',
  initialSocPercentMax: 30,
  initialSocPercentMin: 30,
  maxPowerW: 11000,
  weight: 1,
}

/**
 * Builds an in-memory ICoherentContext + connector status for unit tests.
 * @param overrides - Optional overrides bag for context knobs.
 * @param overrides.conversionEfficiency - DC outlet-to-inlet conversion efficiency.
 * @param overrides.currentType - `CurrentType.AC` or `CurrentType.DC`.
 * @param overrides.evseMaxPowerW - Template input power; the mock applies DC efficiency like production.
 * @param overrides.evseMeterValues - When defined and `groupUnderEvse !== false`, exposed via
 *   `getEvseStatus(evseId).MeterValues`. When omitted with `groupUnderEvse === true`,
 *   `getEvseStatus(evseId).MeterValues` is `undefined` (EVSE grouping present with no
 *   EVSE-level MeterValues configured).
 * @param overrides.groupUnderEvse - Explicit EVSE grouping flag. When `true`,
 *   `getEvseIdByConnectorId` returns 1 regardless of `evseMeterValues`. When
 *   `undefined`, grouping is implied by `evseMeterValues != null` (backward-compat).
 *   Set to `false` to force flat-connector layout even with `evseMeterValues` defined.
 * @param overrides.numberOfPhases - Number of AC phases (ignored for DC).
 * @param overrides.siblingConnectorMeterValues - When defined and grouping is active,
 *   adds a sibling connector (id 2) under EVSE 1 with the given `MeterValues`. Lets
 *   tests verify that the coherent path does NOT aggregate sibling-connector
 *   templates when EVSE-level MeterValues is undefined or empty (documented
 *   divergence from `getSampledValueTemplate`).
 * @param overrides.voltageOut - Nominal phase voltage.
 * @returns Bundle exposing context, sessions map, station info, and connector status.
 */
const buildContext = (
  overrides: {
    conversionEfficiency?: number
    currentType?: CurrentType
    evseMaxPowerW?: number
    evseMeterValues?: SampledValueTemplate[]
    groupUnderEvse?: boolean
    numberOfPhases?: number
    siblingConnectorMeterValues?: SampledValueTemplate[]
    voltageOut?: Voltage
  } = {}
): {
  connectorStatus: ConnectorStatus
  context: ICoherentContext
  mainConnectorStatus: ConnectorStatus
  sessions: Map<number | string, CoherentSession>
  stationInfo: ChargingStationInfo
} => {
  const numberOfPhases = overrides.numberOfPhases ?? 1
  const voltageOut = overrides.voltageOut ?? Voltage.VOLTAGE_230
  const evseMax = overrides.evseMaxPowerW ?? 22000

  const stationInfo: ChargingStationInfo = {
    baseName: 'CS-TEST',
    chargePointModel: 'model',
    chargePointVendor: 'vendor',
    coherentMeterValues: true,
    ...(overrides.conversionEfficiency != null && {
      conversionEfficiency: overrides.conversionEfficiency,
    }),
    currentOutType: overrides.currentType ?? CurrentType.AC,
    hashId: 'hash-1',
    numberOfPhases,
    ocppVersion: OCPPVersion.VERSION_16,
    randomSeed: 42,
    templateIndex: 0,
    templateName: 'CS-TEST',
    voltageOut,
  }

  const connectorStatus: ConnectorStatus = {
    availability: AvailabilityType.Operative,
    energyActiveImportRegisterValue: 0,
    MeterValues: [],
    transactionEnergyActiveImportRegisterValue: 0,
    transactionId: 1,
  }

  const mainConnectorStatus: ConnectorStatus = {
    availability: AvailabilityType.Operative,
    energyActiveImportRegisterValue: 0,
    MeterValues: [],
    transactionEnergyActiveImportRegisterValue: 0,
  }

  const sessions = new Map<number | string, CoherentSession>()

  const context: ICoherentContext = {
    getConnectorMaximumAvailablePower: () =>
      (overrides.currentType ?? CurrentType.AC) === CurrentType.DC
        ? evseMax * (overrides.conversionEfficiency ?? 1)
        : evseMax,
    getConnectorStatus: () => connectorStatus,
    getEvseIdByConnectorId: () => {
      // groupUnderEvse takes precedence over evseMeterValues heuristic.
      // Undefined groupUnderEvse falls back to evseMeterValues != null.
      if (overrides.groupUnderEvse === true) return 1
      if (overrides.groupUnderEvse === false) return undefined
      return overrides.evseMeterValues != null ? 1 : undefined
    },
    getEvseStatus: (evseId: number) => {
      if (evseId === 0) {
        return {
          availability: AvailabilityType.Operative,
          connectors: new Map<number, ConnectorStatus>([[0, mainConnectorStatus]]),
        }
      }
      const grouped =
        overrides.groupUnderEvse === true ||
        (overrides.groupUnderEvse !== false && overrides.evseMeterValues != null)
      if (!(grouped && evseId === 1)) return undefined
      const connectors = new Map<number, ConnectorStatus>([[1, connectorStatus]])
      if (overrides.siblingConnectorMeterValues != null) {
        connectors.set(2, {
          availability: AvailabilityType.Operative,
          energyActiveImportRegisterValue: 0,
          MeterValues: overrides.siblingConnectorMeterValues,
          transactionEnergyActiveImportRegisterValue: 0,
          transactionId: 2,
        })
      }
      return {
        availability: AvailabilityType.Operative,
        connectors,
        MeterValues: overrides.evseMeterValues,
      }
    },
    getNumberOfPhases: () => numberOfPhases,
    getVoltageOut: () => voltageOut,
    logPrefix: () => '[test]',
    stationInfo,
  }
  return { connectorStatus, context, mainConnectorStatus, sessions, stationInfo }
}

const templatesFor = (
  measurands: MeterValueMeasurand[],
  energyUnit: MeterValueUnit = MeterValueUnit.WATT_HOUR
): SampledValueTemplate[] => {
  return measurands.map(measurand => {
    const unit =
      measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
        ? energyUnit
        : measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT
          ? MeterValueUnit.WATT
          : undefined
    return unit != null ? { measurand, unit } : { measurand }
  })
}

/**
 * OCPP 1.6-style pass-through SampledValue builder used in unit tests. Keeps
 * the numeric value accessible for algebraic invariant checks.
 * @param template - SampledValueTemplate.
 * @param value - Numeric value to be serialized.
 * @returns Minimal SampledValue with stringified value.
 */
const passThroughBuilder: BuildVersionedSampledValue = buildOCPP16SampledValue

/**
 * Creates a coherent session and asserts it is defined. Encapsulates the
 * `undefined` fallback so callers avoid non-null assertions.
 * @param context - ICoherentContext.
 * @param options - Session parameters (see createCoherentSession).
 * @returns The created session.
 */
const createSessionOrFail = (
  context: ICoherentContext,
  options: Parameters<typeof createCoherentSession>[1]
): CoherentSession => {
  const session = createCoherentSession(context, options)
  assert.ok(session != null, 'expected a session to be created')
  return session
}

const advanceDcEnergyAtLocations = (
  locations: readonly (MeterValueLocation | undefined)[]
): {
  connectorEnergyWh: number
  inletEnergyWh: number | undefined
  outletEnergyWh: number | undefined
  stationEnergyWh: number
} => {
  const { connectorStatus, context, mainConnectorStatus, sessions } = buildContext({
    conversionEfficiency: 0.8,
    currentType: CurrentType.DC,
    evseMaxPowerW: 1000,
    groupUnderEvse: true,
  })
  const session = createSessionOrFail(context, {
    connectorId: 1,
    now: 0,
    profiles: [baseProfile],
    rampUpDurationMs: 0,
    rootSeed: 42,
    transactionId: 1,
  })
  sessions.set(1, session)
  connectorStatus.MeterValues = locations.map(location => ({
    ...(location != null && { location }),
    measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
    unit: MeterValueUnit.WATT_HOUR,
    value: 0,
  }))

  const meterValue = buildCoherentMeterValue(
    context,
    session,
    (template, value, sampleContext, phase) =>
      buildOCPP20SampledValue(template, value, sampleContext, phase).sampledValue,
    {
      intervalMs: 3_600_000,
      nowMs: 3_600_000,
      rootSeed: 42,
      voltageNoise: false,
    }
  )
  const energyAt = (location: MeterValueLocation): number | undefined => {
    const sampledValue = meterValue.sampledValue.find(sample => sample.location === location)
    return sampledValue == null ? undefined : Number(sampledValue.value)
  }

  return {
    connectorEnergyWh: connectorStatus.energyActiveImportRegisterValue ?? 0,
    inletEnergyWh: energyAt(MeterValueLocation.INLET),
    outletEnergyWh: energyAt(MeterValueLocation.OUTLET),
    stationEnergyWh: mainConnectorStatus.energyActiveImportRegisterValue ?? 0,
  }
}

await describe('CoherentMeterValues', async () => {
  afterEach(() => {
    standardCleanup()
  })

  await describe('resolveRootSeed', async () => {
    await it('should prefer explicit randomSeed', () => {
      assert.strictEqual(resolveRootSeed({ hashId: 'x', randomSeed: 12345 }), 12345)
    })

    await it('should derive from hashId when randomSeed is missing', () => {
      const a = resolveRootSeed({ hashId: 'x' })
      const b = resolveRootSeed({ hashId: 'x' })
      assert.strictEqual(a, b)
      assert.notStrictEqual(a, resolveRootSeed({ hashId: 'y' }))
    })

    await it('should be stable and non-zero for empty hashId', () => {
      const seed = resolveRootSeed({ hashId: '' })
      assert.strictEqual(typeof seed, 'number')
      assert.ok(seed >>> 0 === seed, 'expected a 32-bit unsigned integer')
    })
  })

  await describe('AC 1-phase invariants', async () => {
    await it('should satisfy P = V·I·phases within ±0.01 W after rounding', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 7400,
        numberOfPhases: 1,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })

      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const expected = sample.voltageV * sample.currentA * 1
      assert.ok(
        Math.abs(sample.powerW - expected) <= 0.01,
        `AC1: |P - V·I·phases|=${Math.abs(sample.powerW - expected).toString()} exceeded 0.01W tolerance`
      )
    })
  })

  await describe('AC 3-phase invariants', async () => {
    await it('should satisfy P = V·I·3 within ±0.01 W after rounding', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 7,
        transactionId: 1,
      })
      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: 10000,
        nowMs: 10000,
        rootSeed: 7,
        voltageNoise: false,
      })
      const expected = sample.voltageV * sample.currentA * 3
      assert.ok(
        Math.abs(sample.powerW - expected) <= 0.01,
        `AC3: |P - V·I·3|=${Math.abs(sample.powerW - expected).toString()} exceeded 0.01W tolerance`
      )
    })
  })

  await describe('DC invariants', async () => {
    await it('should satisfy P = V·I within ±0.01 W after rounding', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.DC,
        evseMaxPowerW: 50000,
        voltageOut: Voltage.VOLTAGE_400,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 1337,
        transactionId: 1,
      })
      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: 5000,
        nowMs: 5000,
        rootSeed: 1337,
        voltageNoise: false,
      })
      const expected = sample.voltageV * sample.currentA
      assert.ok(
        Math.abs(sample.powerW - expected) <= 0.01,
        `DC: |P - V·I|=${Math.abs(sample.powerW - expected).toString()} exceeded 0.01W tolerance`
      )
    })
  })

  await describe('SoC saturation', async () => {
    await it('should produce zero power and no ΔE when SoC ≥ 100', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })

      session.socPercent = 100
      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      assert.strictEqual(sample.powerW, 0)
      assert.strictEqual(sample.currentA, 0)
      assert.strictEqual(sample.deltaEnergyWh, 0)
    })

    await it('should keep SoC as a fixed point at 100 %', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })

      session.socPercent = 100
      sessions.set(1, session)
      for (let i = 0; i < 5; i++) {
        computeCoherentSample(context, connectorStatus, session, {
          intervalMs: TEST_METER_VALUES_INTERVAL_MS,
          nowMs: TEST_METER_VALUES_INTERVAL_MS * (i + 1),
          rootSeed: 42,
          voltageNoise: false,
        })
      }
      assert.strictEqual(session.socPercent, 100)
    })
  })

  await describe('multi-sample monotonicity', async () => {
    await it('should keep energy and SoC monotone non-decreasing over N samples', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      let prevEnergy = 0
      let prevSoc = 0
      for (let i = 0; i < 30; i++) {
        const sample = computeCoherentSample(context, connectorStatus, session, {
          intervalMs: 10000,
          nowMs: 10000 * (i + 1),
          rootSeed: 42,
          voltageNoise: false,
        })
        // The exported register is projected; caller applies advance. Simulate.
        connectorStatus.energyActiveImportRegisterValue =
          (connectorStatus.energyActiveImportRegisterValue ?? 0) + sample.deltaEnergyWh
        connectorStatus.transactionEnergyActiveImportRegisterValue =
          (connectorStatus.transactionEnergyActiveImportRegisterValue ?? 0) + sample.deltaEnergyWh
        assert.ok(sample.energyRegisterWh >= prevEnergy)
        assert.ok(sample.socPercent >= prevSoc)
        prevEnergy = sample.energyRegisterWh
        prevSoc = sample.socPercent
      }
    })
  })

  await describe('energy register ownership', async () => {
    await it('should advance registers even when Energy measurand is not emitted', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      // Only SoC + Voltage — no Energy template configured.
      connectorStatus.MeterValues = templatesFor([
        MeterValueMeasurand.STATE_OF_CHARGE,
        MeterValueMeasurand.VOLTAGE,
      ])
      const before = connectorStatus.energyActiveImportRegisterValue ?? 0
      buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const after = connectorStatus.energyActiveImportRegisterValue ?? 0
      assert.ok(after > before, 'energy register must advance regardless of template presence')
    })

    await it('should keep DC connector energy output-side and project Inlet energy input-side', () => {
      assert.deepStrictEqual(advanceDcEnergyAtLocations([MeterValueLocation.INLET]), {
        connectorEnergyWh: 800,
        inletEnergyWh: 1000,
        outletEnergyWh: undefined,
        stationEnergyWh: 1000,
      })
      assert.deepStrictEqual(advanceDcEnergyAtLocations([MeterValueLocation.OUTLET]), {
        connectorEnergyWh: 800,
        inletEnergyWh: undefined,
        outletEnergyWh: 800,
        stationEnergyWh: 1000,
      })
      assert.deepStrictEqual(advanceDcEnergyAtLocations([undefined]), {
        connectorEnergyWh: 800,
        inletEnergyWh: undefined,
        outletEnergyWh: 800,
        stationEnergyWh: 1000,
      })
    })

    await it('should project coherent DC power and energy to each configured meter side exactly once', () => {
      const { connectorStatus, context, sessions } = buildContext({
        conversionEfficiency: 0.8,
        currentType: CurrentType.DC,
        evseMaxPowerW: 1000,
        groupUnderEvse: true,
        voltageOut: Voltage.VOLTAGE_400,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [MeterValueLocation.INLET, MeterValueLocation.OUTLET].flatMap(
        location => [
          {
            location,
            measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
            unit: MeterValueUnit.WATT,
          },
          {
            location,
            measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
            unit: MeterValueUnit.WATT_HOUR,
          },
        ]
      )

      const meterValue = buildCoherentMeterValue(
        context,
        session,
        (template, value, sampleContext, phase) =>
          buildOCPP20SampledValue(template, value, sampleContext, phase).sampledValue,
        {
          intervalMs: 3_600_000,
          nowMs: 3_600_000,
          rootSeed: 42,
          voltageNoise: false,
        },
        {
          connectorStatusOverride: connectorStatus,
          enabledMeasurands: undefined,
          evseIdOverride: 1,
          mvContext: undefined,
          registerValuesWithoutPhases: undefined,
          timestamp: new Date(3_600_000),
        }
      )
      const values = meterValue.sampledValue.map(sample => [
        sample.measurand,
        sample.location,
        Number(sample.value),
      ])

      assert.deepStrictEqual(values, [
        [MeterValueMeasurand.POWER_ACTIVE_IMPORT, MeterValueLocation.INLET, 1000],
        [MeterValueMeasurand.POWER_ACTIVE_IMPORT, MeterValueLocation.OUTLET, 800],
        [MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER, MeterValueLocation.INLET, 1000],
        [MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER, MeterValueLocation.OUTLET, 800],
      ])
    })

    await it('should omit unsupported explicit DC inlet current and voltage templates', () => {
      const { connectorStatus, context, sessions } = buildContext({
        conversionEfficiency: 0.8,
        currentType: CurrentType.DC,
        evseMaxPowerW: 1000,
        groupUnderEvse: true,
        voltageOut: Voltage.VOLTAGE_400,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [
        MeterValueMeasurand.VOLTAGE,
        MeterValueMeasurand.CURRENT_IMPORT,
      ].flatMap(measurand =>
        [MeterValueLocation.INLET, MeterValueLocation.OUTLET, undefined].map(location => ({
          ...(location != null && { location }),
          measurand,
          unit:
            measurand === MeterValueMeasurand.VOLTAGE ? MeterValueUnit.VOLT : MeterValueUnit.AMP,
        }))
      )

      const meterValue = buildCoherentMeterValue(
        context,
        session,
        (template, value, sampleContext, phase) =>
          buildOCPP20SampledValue(template, value, sampleContext, phase).sampledValue,
        {
          intervalMs: 1000,
          nowMs: 1000,
          rootSeed: 42,
          voltageNoise: false,
        },
        {
          connectorStatusOverride: connectorStatus,
          enabledMeasurands: undefined,
          evseIdOverride: 1,
          mvContext: undefined,
          registerValuesWithoutPhases: undefined,
          timestamp: new Date(1000),
        }
      )

      for (const measurand of [MeterValueMeasurand.VOLTAGE, MeterValueMeasurand.CURRENT_IMPORT]) {
        const samples = meterValue.sampledValue.filter(sample => sample.measurand === measurand)
        assert.strictEqual(samples.length, 2)
        assert.ok(samples.every(sample => sample.location === MeterValueLocation.OUTLET))
      }
    })

    await it('should keep mixed DC energy projections and main input energy order-independent', () => {
      const outletThenInlet = advanceDcEnergyAtLocations([
        MeterValueLocation.OUTLET,
        MeterValueLocation.INLET,
      ])
      const inletThenOutlet = advanceDcEnergyAtLocations([
        MeterValueLocation.INLET,
        MeterValueLocation.OUTLET,
      ])

      assert.deepStrictEqual(outletThenInlet, {
        connectorEnergyWh: 800,
        inletEnergyWh: 1000,
        outletEnergyWh: 800,
        stationEnergyWh: 1000,
      })
      assert.deepStrictEqual(inletThenOutlet, outletThenInlet)
    })

    await it('should serialize a coherent snapshot without advancing registers or SoC', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = templatesFor([
        MeterValueMeasurand.POWER_ACTIVE_IMPORT,
        MeterValueMeasurand.CURRENT_IMPORT,
        MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
      ])
      buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const registerBefore = connectorStatus.energyActiveImportRegisterValue
      const transactionRegisterBefore = connectorStatus.transactionEnergyActiveImportRegisterValue
      const socBefore = session.socPercent

      const snapshot = buildCoherentMeterValueSnapshot(context, session, passThroughBuilder)

      assert.ok(snapshot.sampledValue.length > 0)
      assert.strictEqual(connectorStatus.energyActiveImportRegisterValue, registerBefore)
      assert.strictEqual(
        connectorStatus.transactionEnergyActiveImportRegisterValue,
        transactionRegisterBefore
      )
      assert.strictEqual(session.socPercent, socBefore)
    })

    await it('should preserve the zero-flow snapshot for Transaction.Begin', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = templatesFor([
        MeterValueMeasurand.POWER_ACTIVE_IMPORT,
        MeterValueMeasurand.CURRENT_IMPORT,
        MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
      ])
      const registerBefore = connectorStatus.energyActiveImportRegisterValue
      const transactionRegisterBefore = connectorStatus.transactionEnergyActiveImportRegisterValue
      const socBefore = session.socPercent

      const meterValue = buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        { intervalMs: 0, nowMs: TEST_METER_VALUES_INTERVAL_MS, rootSeed: 42 },
        {
          mvContext: MeterValueContext.TRANSACTION_BEGIN,
        }
      )

      assert.strictEqual(
        Number(
          meterValue.sampledValue.find(
            sample => sample.measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT
          )?.value
        ),
        0
      )
      assert.strictEqual(
        Number(
          meterValue.sampledValue.find(
            sample => sample.measurand === MeterValueMeasurand.CURRENT_IMPORT
          )?.value
        ),
        0
      )
      assert.strictEqual(connectorStatus.energyActiveImportRegisterValue, registerBefore)
      assert.strictEqual(
        connectorStatus.transactionEnergyActiveImportRegisterValue,
        transactionRegisterBefore
      )
      assert.strictEqual(session.socPercent, socBefore)
    })

    await it('should advance elapsed energy for Transaction.End even with interval zero', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = templatesFor([
        MeterValueMeasurand.POWER_ACTIVE_IMPORT,
        MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
      ])
      const registerBefore = connectorStatus.energyActiveImportRegisterValue ?? 0
      const socBefore = session.socPercent

      const meterValue = buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        { intervalMs: 0, nowMs: TEST_METER_VALUES_INTERVAL_MS, rootSeed: 42 },
        {
          mvContext: MeterValueContext.TRANSACTION_END,
        }
      )

      assert.ok(
        Number(
          meterValue.sampledValue.find(
            sample => sample.measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT
          )?.value
        ) > 0
      )
      assert.ok((connectorStatus.energyActiveImportRegisterValue ?? 0) > registerBefore)
      assert.ok(session.socPercent > socBefore)
    })

    await it('should use the EVSE-qualified connector power limit', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = templatesFor([MeterValueMeasurand.POWER_ACTIVE_IMPORT])
      let requestedIdentity: [number, number | undefined] | undefined
      context.getConnectorMaximumAvailablePower = (connectorId, evseId) => {
        requestedIdentity = [connectorId, evseId]
        return 22000
      }

      buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        {
          intervalMs: TEST_METER_VALUES_INTERVAL_MS,
          nowMs: TEST_METER_VALUES_INTERVAL_MS,
          rootSeed: 42,
          voltageNoise: false,
        },
        {
          connectorStatusOverride: connectorStatus,
          enabledMeasurands: undefined,
          evseIdOverride: 2,
          mvContext: undefined,
          registerValuesWithoutPhases: undefined,
          timestamp: new Date(0),
        }
      )

      assert.deepStrictEqual(requestedIdentity, [1, 2])
    })

    await it('should preserve enabled fixed non-physical measurands in coherent snapshots', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [
        {
          fluctuationPercent: 0,
          measurand: MeterValueMeasurand.FREQUENCY,
          value: '50',
        },
        {
          fluctuationPercent: 0,
          measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
          unit: MeterValueUnit.WATT,
          value: '9999',
        },
        {
          measurand: MeterValueMeasurand.POWER_FACTOR,
          value: '50Hz',
        },
        { measurand: MeterValueMeasurand.CURRENT_EXPORT },
      ]
      const enabledMeasurands = new Set([
        MeterValueMeasurand.CURRENT_EXPORT,
        MeterValueMeasurand.FREQUENCY,
        MeterValueMeasurand.POWER_ACTIVE_IMPORT,
        MeterValueMeasurand.POWER_FACTOR,
      ])

      const snapshot = buildCoherentMeterValueSnapshot(context, session, passThroughBuilder, {
        enabledMeasurands,
      })

      assert.strictEqual(
        snapshot.sampledValue.find(value => value.measurand === MeterValueMeasurand.FREQUENCY)
          ?.value,
        '50'
      )
      assert.strictEqual(
        snapshot.sampledValue.find(
          value => value.measurand === MeterValueMeasurand.POWER_ACTIVE_IMPORT
        )?.value,
        '0'
      )
      assert.strictEqual(
        snapshot.sampledValue.some(value => value.measurand === MeterValueMeasurand.CURRENT_EXPORT),
        false
      )
      assert.strictEqual(
        snapshot.sampledValue.some(value => value.measurand === MeterValueMeasurand.POWER_FACTOR),
        false
      )
    })
  })

  await describe('Wh / kWh unit conversion', async () => {
    await it('should emit Wh raw when template unit is Wh', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = templatesFor(
        [MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER],
        MeterValueUnit.WATT_HOUR
      )
      const meterValue = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: 3_600_000, // 1 h → 1 Wh per 1 W
        nowMs: 3_600_000,
        rootSeed: 42,
        voltageNoise: false,
      })
      const registerWh = connectorStatus.energyActiveImportRegisterValue ?? 0
      const emitted = Number(meterValue.sampledValue[0].value)
      // Rounded to 2 decimals: emitted ≈ registerWh.
      assert.ok(
        Math.abs(emitted - Math.round(registerWh * 100) / 100) < 0.01,
        `Wh mismatch: registerWh=${registerWh.toString()} emitted=${emitted.toString()}`
      )
    })

    await it('should emit kWh divided by 1000 when template unit is kWh', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = templatesFor(
        [MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER],
        MeterValueUnit.KILO_WATT_HOUR
      )
      const meterValue = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: 3_600_000,
        nowMs: 3_600_000,
        rootSeed: 42,
        voltageNoise: false,
      })
      const registerWh = connectorStatus.energyActiveImportRegisterValue ?? 0
      const emitted = Number(meterValue.sampledValue[0].value)
      const expectedKwh = Math.round((registerWh / 1000) * 100) / 100
      assert.ok(
        Math.abs(emitted - expectedKwh) < 0.01,
        `kWh mismatch: registerWh=${registerWh.toString()} emitted=${emitted.toString()} expectedKwh=${expectedKwh.toString()}`
      )
    })
  })

  await describe('voltage noise across samples', async () => {
    await it('should advance the voltage PRNG state across samples with voltageNoise=true', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 1,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      const voltages: number[] = []
      for (let i = 0; i < 5; i++) {
        const sample = computeCoherentSample(context, connectorStatus, session, {
          intervalMs: TEST_METER_VALUES_INTERVAL_MS,
          nowMs: TEST_METER_VALUES_INTERVAL_MS * (i + 1),
          rootSeed: 42,
        })
        voltages.push(sample.voltageV)
      }
      const uniqueVoltages = new Set(voltages)
      assert.ok(
        uniqueVoltages.size >= 2,
        `voltage noise stagnated across samples (PRNG seed reset each call): ${voltages
          .map(v => v.toString())
          .join(', ')}`
      )
      for (const v of voltages) {
        assert.ok(
          v >= 230 * 0.99 - 1e-6 && v <= 230 * 1.01 + 1e-6,
          `voltage out of ±1 % band: ${v.toString()}`
        )
      }
    })
  })

  await describe('SoC cap energy coherency', async () => {
    await it('should clamp deltaEnergyWh to remaining battery capacity when crossing 100 % SoC', () => {
      // Taper-free profile so full power is delivered at 99.8 % SoC.
      // 40 kWh battery, 99.8 % SoC → remaining = 0.2/100 × 40000 = 80 Wh.
      // 11 kW × 60 s = 183 Wh would overshoot without clamping.
      const flatProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
      }
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 1,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [flatProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      session.socPercent = 99.8
      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: 60000,
        nowMs: 60000,
        rootSeed: 42,
        voltageNoise: false,
      })
      const remainingWh = ((100 - 99.8) / 100) * flatProfile.batteryCapacityWh
      assert.ok(
        sample.deltaEnergyWh <= remainingWh + 1e-6,
        `deltaEnergyWh=${sample.deltaEnergyWh.toString()} exceeded remaining capacity ${remainingWh.toString()} Wh`
      )
      assert.strictEqual(sample.socPercent, 100)
      // INV-3 (P × Δt / 3.6e6 = ΔE): reported P must be recomputed from clamped ΔE.
      const expectedPowerW = (sample.deltaEnergyWh * 3_600_000) / 60000
      assert.ok(
        Math.abs(sample.powerW - expectedPowerW) <= 1,
        `emitted powerW=${sample.powerW.toString()} incoherent with clamped ΔE (expected ~${expectedPowerW.toString()} W)`
      )
      assert.ok(
        Math.abs(sample.deltaEnergyWh - remainingWh) < 0.01,
        `deltaEnergyWh=${sample.deltaEnergyWh.toString()} != remainingWh=${remainingWh.toString()}`
      )
    })
  })

  await describe('determinism', async () => {
    await it('should produce identical sequences for identical seed + transactionId', () => {
      const runOnce = (): number[] => {
        const { connectorStatus, context, sessions } = buildContext()
        const session = createSessionOrFail(context, {
          connectorId: 1,
          now: 0,
          profiles: [baseProfile],
          rampUpDurationMs: 0,
          rootSeed: 42,
          transactionId: 1,
        })
        sessions.set(1, session)
        const values: number[] = []
        for (let i = 0; i < 20; i++) {
          const sample = computeCoherentSample(context, connectorStatus, session, {
            intervalMs: 10000,
            nowMs: 10000 * (i + 1),
            rootSeed: 42,
          })
          values.push(sample.voltageV, sample.powerW, sample.currentA, sample.socPercent)
        }
        return values
      }
      const a = runOnce()
      const b = runOnce()
      assert.deepStrictEqual(a, b)
    })
  })

  await describe('INV-1 in capacity-clamp branch', async () => {
    await it('should keep V·I·phases coherent with reported P after AC 3-phase clamp', () => {
      const flatProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
      }
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [flatProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      session.socPercent = 99.8
      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: 60000,
        nowMs: 60000,
        rootSeed: 42,
        voltageNoise: false,
      })
      const viPhases = sample.voltageV * sample.currentA * 3
      assert.ok(
        Math.abs(sample.powerW - viPhases) <= 0.01,
        `AC 3-phase capacity clamp: |P - V·I·phases|=${Math.abs(sample.powerW - viPhases).toString()} exceeded 2 × ROUNDING_SCALE (0.01 W)`
      )
      const remainingWh = ((100 - 99.8) / 100) * flatProfile.batteryCapacityWh
      assert.ok(
        sample.deltaEnergyWh <= remainingWh + 1e-6,
        `AC 3-phase capacity clamp: ΔE=${sample.deltaEnergyWh.toString()} > remainingWh=${remainingWh.toString()}`
      )
    })

    await it('should keep V·I coherent with reported P after DC clamp', () => {
      const flatProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
      }
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.DC,
        evseMaxPowerW: 50000,
        voltageOut: Voltage.VOLTAGE_400,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [flatProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      session.socPercent = 99.9
      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: 60000,
        nowMs: 60000,
        rootSeed: 42,
        voltageNoise: false,
      })
      const vi = sample.voltageV * sample.currentA
      assert.ok(
        Math.abs(sample.powerW - vi) <= 0.01,
        `DC capacity clamp: |P - V·I|=${Math.abs(sample.powerW - vi).toString()} exceeded 2 × ROUNDING_SCALE (0.01 W)`
      )
    })
  })

  await describe('intervalMs defensive guard', async () => {
    await it('should not contaminate socPercent or deltaEnergyWh with NaN at saturated SoC', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      session.socPercent = 100
      sessions.set(1, session)
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: 0,
        nowMs: 0,
        rootSeed: 42,
        voltageNoise: false,
      })
      assert.ok(!Number.isNaN(sample.powerW), 'powerW must not be NaN')
      assert.ok(!Number.isNaN(sample.currentA), 'currentA must not be NaN')
      assert.ok(!Number.isNaN(sample.deltaEnergyWh), 'deltaEnergyWh must not be NaN')
      assert.ok(!Number.isNaN(sample.socPercent), 'sample.socPercent must not be NaN')
      assert.ok(!Number.isNaN(session.socPercent), 'session.socPercent must not be NaN')
      assert.strictEqual(sample.deltaEnergyWh, 0)
      // Second call to confirm session state stays healthy.
      const next = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      assert.ok(!Number.isNaN(next.powerW))
      assert.ok(!Number.isNaN(session.socPercent))
      assert.strictEqual(session.socPercent, 100)
    })

    await it('should short-circuit on intervalMs=0 with non-saturated SoC', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      const socBefore = session.socPercent
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: 0,
        nowMs: 0,
        rootSeed: 42,
        voltageNoise: false,
      })
      assert.strictEqual(sample.deltaEnergyWh, 0)
      assert.strictEqual(sample.powerW, 0)
      assert.strictEqual(session.socPercent, socBefore)
    })

    await it('should short-circuit on NaN intervalMs without poisoning session state', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      const socBefore = session.socPercent
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: Number.NaN,
        nowMs: 0,
        rootSeed: 42,
        voltageNoise: false,
      })
      assert.ok(Number.isFinite(sample.powerW), 'powerW must be finite')
      assert.ok(Number.isFinite(sample.currentA), 'currentA must be finite')
      assert.ok(Number.isFinite(sample.deltaEnergyWh), 'deltaEnergyWh must be finite')
      assert.ok(Number.isFinite(sample.socPercent), 'sample.socPercent must be finite')
      assert.ok(Number.isFinite(session.socPercent), 'session.socPercent must be finite')
      assert.strictEqual(sample.deltaEnergyWh, 0)
      assert.strictEqual(sample.powerW, 0)
      assert.strictEqual(session.socPercent, socBefore)
    })

    await it('should short-circuit on +Infinity intervalMs without poisoning session state', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      const socBefore = session.socPercent
      const sample = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: Number.POSITIVE_INFINITY,
        nowMs: 0,
        rootSeed: 42,
        voltageNoise: false,
      })
      assert.ok(Number.isFinite(sample.powerW), 'powerW must be finite')
      assert.ok(Number.isFinite(sample.currentA), 'currentA must be finite')
      assert.ok(Number.isFinite(sample.deltaEnergyWh), 'deltaEnergyWh must be finite')
      assert.ok(Number.isFinite(sample.socPercent), 'sample.socPercent must be finite')
      assert.ok(Number.isFinite(session.socPercent), 'session.socPercent must be finite')
      assert.strictEqual(sample.deltaEnergyWh, 0)
      assert.strictEqual(sample.powerW, 0)
      assert.strictEqual(session.socPercent, socBefore)
    })
  })

  await describe('runtime PRNG isolation from session', async () => {
    await it('should not expose voltagePrng on CoherentSession', () => {
      const { context } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      assert.ok(
        !Object.prototype.hasOwnProperty.call(session, 'voltagePrng'),
        'CoherentSession must not carry voltagePrng (owned by module-scope runtime state in CoherentSampleComputer)'
      )
    })

    await it('should restart voltage-noise stream after dispose', () => {
      const { connectorStatus, context, sessions } = buildContext()
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      const v1 = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
      }).voltageV
      const v2 = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: 60000,
        rootSeed: 42,
      }).voltageV
      // Dispose and re-run: v3 must equal v1 (fresh PRNG from same seed).
      assert.ok(disposeCoherentSessionRuntime(session))
      const v3 = computeCoherentSample(context, connectorStatus, session, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: 90000,
        rootSeed: 42,
      }).voltageV
      assert.strictEqual(v3, v1, 'dispose must clear cached PRNG state')
      assert.notStrictEqual(v2, v3, 'without dispose, v2 would differ from a fresh draw')
    })
  })

  await describe('resolveRootSeed DRY dedup', async () => {
    await it('should match hashLabel for the hashId path', () => {
      assert.strictEqual(resolveRootSeed({ hashId: 'abc' }), hashLabel('abc'))
      assert.strictEqual(resolveRootSeed({ hashId: '' }), hashLabel(''))
      assert.strictEqual(resolveRootSeed({ hashId: 'CS-1234' }), hashLabel('CS-1234'))
    })
  })

  await describe('per-phase emission', async () => {
    await it('should emit one SampledValue per phase-qualified template on AC 3-phase', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      // Phase-preserving builder: include template.phase and template.measurand
      // so per-phase emissions can be counted and cross-checked.
      const phaseBuilder: BuildVersionedSampledValue = buildOCPP16SampledValue
      connectorStatus.MeterValues = [
        { measurand: MeterValueMeasurand.VOLTAGE, phase: MeterValuePhase.L1_N },
        { measurand: MeterValueMeasurand.VOLTAGE, phase: MeterValuePhase.L2_N },
        { measurand: MeterValueMeasurand.VOLTAGE, phase: MeterValuePhase.L3_N },
        { measurand: MeterValueMeasurand.VOLTAGE, phase: MeterValuePhase.L1_L2 },
        { measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT, unit: MeterValueUnit.WATT },
        {
          measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT,
        },
        {
          measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT,
        },
        {
          measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
          phase: MeterValuePhase.L3_N,
          unit: MeterValueUnit.WATT,
        },
        { measurand: MeterValueMeasurand.CURRENT_IMPORT, phase: MeterValuePhase.L1 },
        { measurand: MeterValueMeasurand.CURRENT_IMPORT, phase: MeterValuePhase.N },
      ]
      const mv = buildCoherentMeterValue(context, session, phaseBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const byPhase = (measurand: MeterValueMeasurand): Record<string, number> => {
        const out: Record<string, number> = {}
        for (const sv of mv.sampledValue) {
          if ((sv as { measurand?: MeterValueMeasurand }).measurand !== measurand) continue
          const p = (sv as { phase?: string }).phase ?? 'aggregate'
          out[p] = Number((sv as { value: string }).value)
        }
        return out
      }
      const v = byPhase(MeterValueMeasurand.VOLTAGE)
      const p = byPhase(MeterValueMeasurand.POWER_ACTIVE_IMPORT)
      const i = byPhase(MeterValueMeasurand.CURRENT_IMPORT)
      // L-N voltages carry the sampled voltage (nominal here since noise is off).
      assert.strictEqual(v['L1-N'], 230)
      assert.strictEqual(v['L2-N'], 230)
      assert.strictEqual(v['L3-N'], 230)
      // L-L voltage: √3 × V_LN ≈ 398.37.
      assert.ok(
        Math.abs(v['L1-L2'] - Math.sqrt(3) * 230) < 0.01,
        `L-L voltage=${v['L1-L2'].toString()} not ≈ √3·230`
      )
      // Aggregate power exists and per-phase powers sum to it within tolerance.
      const perPhaseSum = p['L1-N'] + p['L2-N'] + p['L3-N']
      assert.ok(
        Math.abs(perPhaseSum - p.aggregate) < 0.05,
        `per-phase Σ=${perPhaseSum.toString()} not ≈ aggregate=${p.aggregate.toString()}`
      )
      // N-phase current is 0 for balanced 3-φ Y.
      assert.strictEqual(i.N, 0)
      // L1 current matches the aggregate line current from computeCoherentSample.
      assert.ok(i.L1 > 0)
    })

    await it('should skip L-L voltage on 1-phase AC (log-and-skip)', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 7400,
        numberOfPhases: 1,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [
        { measurand: MeterValueMeasurand.VOLTAGE, phase: MeterValuePhase.L1_L2 },
        { measurand: MeterValueMeasurand.VOLTAGE, phase: MeterValuePhase.L1_N },
      ]
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const voltageSamples = mv.sampledValue.filter(
        sv => (sv as { measurand?: MeterValueMeasurand }).measurand === MeterValueMeasurand.VOLTAGE
      )
      assert.strictEqual(voltageSamples.length, 1, 'L-L voltage on 1-phase must be skipped')
    })

    await it('should emit per-phase energy register as register/phases on AC 3-phase', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.energyActiveImportRegisterValue = 6000
      connectorStatus.transactionEnergyActiveImportRegisterValue = 6000
      connectorStatus.MeterValues = [
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: 3_600_000,
        nowMs: 3_600_000,
        rootSeed: 42,
        voltageNoise: false,
      })
      const emitted = Number(mv.sampledValue[0].value)
      // register / phases; register is advanced during the call, so the emitted
      // value reflects the post-advance state divided by 3.
      const postRegister = connectorStatus.energyActiveImportRegisterValue ?? 0
      assert.ok(
        Math.abs(emitted - postRegister / 3) < 0.05,
        `L-N register=${emitted.toString()} not ≈ ${(postRegister / 3).toString()}`
      )
    })

    await it('should skip per-phase L-N Energy.Active.Import.Register templates when registerValuesWithoutPhases=true', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.energyActiveImportRegisterValue = 6000
      connectorStatus.transactionEnergyActiveImportRegisterValue = 6000
      connectorStatus.MeterValues = [
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L3_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]
      const mv = buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        { intervalMs: 3_600_000, nowMs: 3_600_000, rootSeed: 42, voltageNoise: false },
        {
          enabledMeasurands: undefined,
          mvContext: undefined,
          registerValuesWithoutPhases: true,
        }
      )
      const energySamples = mv.sampledValue.filter(
        sv =>
          (sv as { measurand?: MeterValueMeasurand }).measurand ===
          MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      )
      assert.strictEqual(
        energySamples.length,
        1,
        'exactly one aggregate Energy.Active.Import.Register sample must be emitted when registerValuesWithoutPhases=true (per-phase L-N templates suppressed)'
      )
      assert.strictEqual(
        (energySamples[0] as { phase?: string }).phase,
        undefined,
        'the surviving sample must be the aggregate (no phase qualifier)'
      )
    })

    await it('should preserve default per-phase L-N Energy.Active.Import.Register emission when registerValuesWithoutPhases is undefined', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.energyActiveImportRegisterValue = 6000
      connectorStatus.transactionEnergyActiveImportRegisterValue = 6000
      connectorStatus.MeterValues = [
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L3_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: 3_600_000,
        nowMs: 3_600_000,
        rootSeed: 42,
        voltageNoise: false,
      })
      const energySamples = mv.sampledValue.filter(
        sv =>
          (sv as { measurand?: MeterValueMeasurand }).measurand ===
          MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      )
      assert.strictEqual(
        energySamples.length,
        3,
        'all 3 per-phase L-N Energy.Active.Import.Register samples must be emitted when flag is unset (default behavior)'
      )
    })

    await it('should not affect Power.Active.Import per-phase emission when registerValuesWithoutPhases=true', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [
        {
          measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT,
        },
        {
          measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT,
        },
        {
          measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
          phase: MeterValuePhase.L3_N,
          unit: MeterValueUnit.WATT,
        },
      ]
      const mv = buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        {
          intervalMs: TEST_METER_VALUES_INTERVAL_MS,
          nowMs: TEST_METER_VALUES_INTERVAL_MS,
          rootSeed: 42,
          voltageNoise: false,
        },
        {
          enabledMeasurands: undefined,
          mvContext: undefined,
          registerValuesWithoutPhases: true,
        }
      )
      const powerSamples = mv.sampledValue.filter(
        sv =>
          (sv as { measurand?: MeterValueMeasurand }).measurand ===
          MeterValueMeasurand.POWER_ACTIVE_IMPORT
      )
      assert.strictEqual(
        powerSamples.length,
        3,
        'Power.Active.Import per-phase L-N templates must remain emitted regardless of registerValuesWithoutPhases (flag scoped to Energy.Active.Import.Register)'
      )
    })

    await it('should synthesize aggregate Energy.Active.Import.Register when only per-phase L-N templates configured and registerValuesWithoutPhases=true', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.energyActiveImportRegisterValue = 6000
      connectorStatus.transactionEnergyActiveImportRegisterValue = 6000
      connectorStatus.MeterValues = [
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L3_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]
      const mv = buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        {
          intervalMs: 3_600_000,
          nowMs: 3_600_000,
          rootSeed: 42,
          voltageNoise: false,
        },
        {
          enabledMeasurands: undefined,
          mvContext: undefined,
          registerValuesWithoutPhases: true,
        }
      )
      const energySamples = mv.sampledValue.filter(
        sv =>
          (sv as { measurand?: MeterValueMeasurand }).measurand ===
          MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      )
      assert.strictEqual(
        energySamples.length,
        1,
        'exactly one synthesized aggregate Energy.Active.Import.Register sample must be emitted when only per-phase L-N templates are configured and registerValuesWithoutPhases=true (spec: "will only report the total energy over all phases")'
      )
      assert.strictEqual(
        (energySamples[0] as { phase?: string }).phase,
        undefined,
        'the synthesized sample must be the aggregate (no phase qualifier)'
      )
      const emitted = Number(energySamples[0].value)
      const postRegister = connectorStatus.energyActiveImportRegisterValue ?? 0
      assert.ok(
        Math.abs(emitted - postRegister) < 0.05,
        `synthesized aggregate=${emitted.toString()} not ≈ ${postRegister.toString()} (total register, not register/phases)`
      )
      assert.strictEqual(
        (energySamples[0] as { unit?: string }).unit,
        MeterValueUnit.WATT_HOUR,
        'synthesized aggregate must inherit unit from the first suppressed L-N template'
      )
    })

    await it('should synthesize aggregate per identity family when Energy.Active.Import.Register bucket mixes families and registerValuesWithoutPhases=true', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.energyActiveImportRegisterValue = 6000
      connectorStatus.transactionEnergyActiveImportRegisterValue = 6000
      // Two identity families in the Energy.Active.Import.Register bucket:
      // - INLET / Wh: per-phase L-N templates only (no aggregate)
      // - OUTLET / Wh: aggregate template only (no per-phase)
      // Correct behavior per family: INLET must synthesize its aggregate,
      // OUTLET's aggregate emits untouched. The pre-fix keyed-only-by-measurand
      // logic would incorrectly rely on OUTLET's aggregate to satisfy INLET
      // and drop INLET's per-phase family without synthesis.
      connectorStatus.MeterValues = [
        {
          location: MeterValueLocation.INLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          location: MeterValueLocation.INLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          location: MeterValueLocation.INLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L3_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          location: MeterValueLocation.OUTLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]
      const mv = buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        {
          intervalMs: 3_600_000,
          nowMs: 3_600_000,
          rootSeed: 42,
          voltageNoise: false,
        },
        {
          enabledMeasurands: undefined,
          mvContext: undefined,
          registerValuesWithoutPhases: true,
        }
      )
      const energySamples = mv.sampledValue.filter(
        sv =>
          (sv as { measurand?: MeterValueMeasurand }).measurand ===
          MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      )
      assert.strictEqual(
        energySamples.length,
        2,
        'both identity families must emit an aggregate: INLET synthesizes, OUTLET keeps its configured aggregate (per-family suppression semantic); pre-fix logic keyed only by measurand would emit exactly 1 (OUTLET) and silently drop the INLET family'
      )
      for (const sv of energySamples) {
        assert.strictEqual(
          (sv as { phase?: string }).phase,
          undefined,
          'both surviving samples must be aggregates (no phase qualifier)'
        )
      }
    })

    await it('should canonicalize recursively reordered customData into one no-phase register family', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [
        {
          customData: { details: { a: 1, b: 2 }, vendorId: 'acme' },
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          customData: (() => {
            const details: Record<string, number> = {}
            details.b = 2
            details.a = 1
            return { details, vendorId: 'acme' }
          })(),
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]

      const meterValue = buildCoherentMeterValue(
        context,
        session,
        passThroughBuilder,
        { intervalMs: 3_600_000, nowMs: 3_600_000, rootSeed: 42, voltageNoise: false },
        {
          enabledMeasurands: undefined,
          mvContext: undefined,
          registerValuesWithoutPhases: true,
        }
      )
      const energySamples = meterValue.sampledValue.filter(
        sample => sample.measurand === MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER
      )

      assert.strictEqual(energySamples.length, 1)
      assert.strictEqual(energySamples[0].phase, undefined)
    })

    await it('should suppress register phases by effective emitted OCPP 2.0 identity', () => {
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.energyActiveImportRegisterValue = 6000
      connectorStatus.MeterValues = [
        { phase: MeterValuePhase.L1_N },
        { context: MeterValueContext.TRANSACTION_BEGIN, phase: MeterValuePhase.L2_N },
        { format: OCPP16MeterValueFormat.SIGNED_DATA, phase: MeterValuePhase.L3_N },
        {
          location: MeterValueLocation.OUTLET,
          phase: MeterValuePhase.L1_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          customData: { vendorId: 'sensor-b' },
          phase: MeterValuePhase.L2_N,
        },
      ]

      const meterValue = buildCoherentMeterValue(
        context,
        session,
        (template, value, sampleContext, phase) =>
          buildOCPP20SampledValue(template, value, sampleContext, phase).sampledValue,
        { intervalMs: 3_600_000, nowMs: 3_600_000, rootSeed: 42, voltageNoise: false },
        {
          enabledMeasurands: undefined,
          mvContext: MeterValueContext.SAMPLE_CLOCK,
          registerValuesWithoutPhases: true,
        }
      )
      const energySamples = meterValue.sampledValue.filter(
        (sample): sample is OCPP20SampledValue =>
          isOCPP20SampledValue(sample) &&
          sample.measurand === OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER
      )

      assert.deepStrictEqual(
        energySamples.map(sample => [
          sample.context,
          sample.location,
          sample.phase,
          sample.unitOfMeasure?.unit,
          sample.customData?.vendorId,
        ]),
        [
          [
            MeterValueContext.SAMPLE_CLOCK,
            MeterValueLocation.OUTLET,
            undefined,
            MeterValueUnit.WATT_HOUR,
            undefined,
          ],
          [
            MeterValueContext.SAMPLE_CLOCK,
            MeterValueLocation.OUTLET,
            undefined,
            MeterValueUnit.WATT_HOUR,
            'sensor-b',
          ],
        ]
      )
    })
  })

  await describe('EVSE-level template fallback', async () => {
    await it('should emit EVSE-level MeterValues when the connector is grouped under an EVSE with a non-empty MeterValues array', () => {
      const evseTemplate: SampledValueTemplate = {
        measurand: MeterValueMeasurand.STATE_OF_CHARGE,
        unit: MeterValueUnit.PERCENT,
      }
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        evseMeterValues: [evseTemplate],
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      // Connector-level templates ignored when EVSE-level is defined and non-empty.
      connectorStatus.MeterValues = [
        {
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const measurands = mv.sampledValue.map(
        sv => (sv as { measurand?: MeterValueMeasurand }).measurand
      )
      assert.deepStrictEqual(
        measurands,
        [MeterValueMeasurand.STATE_OF_CHARGE],
        'EVSE-level MeterValues (SoC only) must override connector-level (Energy only); connector Energy template must not emit'
      )
    })

    await it('should fall back to connector-level MeterValues when no EVSE grouping exists', () => {
      const connectorTemplate: SampledValueTemplate = {
        measurand: MeterValueMeasurand.STATE_OF_CHARGE,
        unit: MeterValueUnit.PERCENT,
      }
      // No evseMeterValues override => getEvseIdByConnectorId returns undefined.
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [connectorTemplate]
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const measurands = mv.sampledValue.map(
        sv => (sv as { measurand?: MeterValueMeasurand }).measurand
      )
      assert.deepStrictEqual(
        measurands,
        [MeterValueMeasurand.STATE_OF_CHARGE],
        'connector-level MeterValues must emit when the connector is not grouped under an EVSE'
      )
    })

    await it('should fall back to connector-level MeterValues when EVSE grouping exists but EVSE-level MeterValues array is empty', () => {
      const connectorTemplate: SampledValueTemplate = {
        measurand: MeterValueMeasurand.STATE_OF_CHARGE,
        unit: MeterValueUnit.PERCENT,
      }
      // evseMeterValues=[] => getEvseIdByConnectorId returns 1, getEvseStatus(1).MeterValues = [].
      // resolveTemplates must skip the empty EVSE array and fall back to connector-level.
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        evseMeterValues: [],
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [connectorTemplate]
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const measurands = mv.sampledValue.map(
        sv => (sv as { measurand?: MeterValueMeasurand }).measurand
      )
      assert.deepStrictEqual(
        measurands,
        [MeterValueMeasurand.STATE_OF_CHARGE],
        'connector-level MeterValues must emit when EVSE grouping exists but the EVSE-level MeterValues array is empty'
      )
    })

    await it('should fall back to connector-level MeterValues when EVSE grouping exists but EVSE-level MeterValues is undefined', () => {
      const connectorTemplate: SampledValueTemplate = {
        measurand: MeterValueMeasurand.STATE_OF_CHARGE,
        unit: MeterValueUnit.PERCENT,
      }
      // groupUnderEvse=true + no evseMeterValues => getEvseIdByConnectorId returns 1,
      // getEvseStatus(1).MeterValues = undefined. resolveTemplates must fall back
      // to connector-level (guard: isNotEmptyArray(evseTemplates) narrows undefined
      // and empty-array to false uniformly).
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        groupUnderEvse: true,
        numberOfPhases: 3,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = [connectorTemplate]
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      const measurands = mv.sampledValue.map(
        sv => (sv as { measurand?: MeterValueMeasurand }).measurand
      )
      assert.deepStrictEqual(
        measurands,
        [MeterValueMeasurand.STATE_OF_CHARGE],
        'connector-level MeterValues must emit when EVSE grouping exists but EVSE-level MeterValues is undefined (both undefined and empty-array branches must fall back)'
      )
    })

    await it('should NOT aggregate sibling-connector MeterValues when EVSE-level MeterValues is undefined or empty (documented divergence from getSampledValueTemplate)', () => {
      // Sibling connector under the same EVSE has POWER_ACTIVE_IMPORT template.
      // Queried connector has empty MeterValues. EVSE-level MeterValues is empty.
      // Reference `getSampledValueTemplate` would aggregate: emit Power from sibling.
      // Coherent `resolveTemplates` deliberately does NOT (per-connector template
      // ownership) so nothing emits.
      const siblingTemplate: SampledValueTemplate = {
        measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
        unit: MeterValueUnit.WATT,
      }
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 22000,
        evseMeterValues: [],
        groupUnderEvse: true,
        numberOfPhases: 3,
        siblingConnectorMeterValues: [siblingTemplate],
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [baseProfile],
        rampUpDurationMs: 0,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      connectorStatus.MeterValues = []
      const mv = buildCoherentMeterValue(context, session, passThroughBuilder, {
        intervalMs: TEST_METER_VALUES_INTERVAL_MS,
        nowMs: TEST_METER_VALUES_INTERVAL_MS,
        rootSeed: 42,
        voltageNoise: false,
      })
      assert.strictEqual(
        mv.sampledValue.length,
        0,
        'coherent path must NOT aggregate sibling-connector templates under the same EVSE; reference getSampledValueTemplate would emit sibling Power, coherent must emit nothing per documented one-source-per-connector divergence'
      )
    })
  })

  await describe('powerFactor', async () => {
    await it('should raise emitted current inversely proportional to powerFactor when set to 0.95', () => {
      const flatProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
      }
      const flatProfileWithPF: EvProfile = { ...flatProfile, powerFactor: 0.95 }
      const runOnce = (profile: EvProfile): number => {
        const { connectorStatus, context, sessions } = buildContext({
          currentType: CurrentType.AC,
          evseMaxPowerW: 7400,
          numberOfPhases: 1,
          voltageOut: Voltage.VOLTAGE_230,
        })
        const session = createSessionOrFail(context, {
          connectorId: 1,
          now: 0,
          profiles: [profile],
          rampUpDurationMs: 0,
          rootSeed: 42,
          transactionId: 1,
        })
        sessions.set(1, session)
        return computeCoherentSample(context, connectorStatus, session, {
          intervalMs: TEST_METER_VALUES_INTERVAL_MS,
          nowMs: TEST_METER_VALUES_INTERVAL_MS,
          rootSeed: 42,
          voltageNoise: false,
        }).currentA
      }
      const baselineCurrent = runOnce(flatProfile)
      const currentWithPF = runOnce(flatProfileWithPF)
      const expectedRatio = 1 / 0.95
      const actualRatio = currentWithPF / baselineCurrent
      assert.ok(
        Math.abs(actualRatio - expectedRatio) < 0.01,
        `powerFactor=0.95 must raise current inversely proportional: ratio=${actualRatio.toString()} expected=${expectedRatio.toString()}`
      )
    })

    await it('should preserve baseline behavior when powerFactor is absent', () => {
      const flatProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
      }
      const flatProfileWithUnity: EvProfile = { ...flatProfile, powerFactor: 1 }
      const runOnce = (profile: EvProfile): { currentA: number; powerW: number } => {
        const { connectorStatus, context, sessions } = buildContext({
          currentType: CurrentType.AC,
          evseMaxPowerW: 22000,
          numberOfPhases: 3,
          voltageOut: Voltage.VOLTAGE_230,
        })
        const session = createSessionOrFail(context, {
          connectorId: 1,
          now: 0,
          profiles: [profile],
          rampUpDurationMs: 0,
          rootSeed: 42,
          transactionId: 1,
        })
        sessions.set(1, session)
        const sample = computeCoherentSample(context, connectorStatus, session, {
          intervalMs: TEST_METER_VALUES_INTERVAL_MS,
          nowMs: TEST_METER_VALUES_INTERVAL_MS,
          rootSeed: 42,
          voltageNoise: false,
        })
        return { currentA: sample.currentA, powerW: sample.powerW }
      }
      const baseline = runOnce(flatProfile)
      const withUnity = runOnce(flatProfileWithUnity)
      assert.strictEqual(
        baseline.currentA,
        withUnity.currentA,
        'absent powerFactor must produce identical current to powerFactor=1'
      )
      assert.strictEqual(
        baseline.powerW,
        withUnity.powerW,
        'absent powerFactor must produce identical power to powerFactor=1'
      )
    })

    await it('should ignore powerFactor on DC profiles (no reactive component)', () => {
      const flatProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
      }
      const flatProfileWithPF: EvProfile = { ...flatProfile, powerFactor: 0.7 }
      const runOnce = (profile: EvProfile): { currentA: number; powerW: number } => {
        const { connectorStatus, context, sessions } = buildContext({
          currentType: CurrentType.DC,
          evseMaxPowerW: 50000,
          numberOfPhases: 0,
          voltageOut: Voltage.VOLTAGE_400,
        })
        const session = createSessionOrFail(context, {
          connectorId: 1,
          now: 0,
          profiles: [profile],
          rampUpDurationMs: 0,
          rootSeed: 42,
          transactionId: 1,
        })
        sessions.set(1, session)
        const sample = computeCoherentSample(context, connectorStatus, session, {
          intervalMs: TEST_METER_VALUES_INTERVAL_MS,
          nowMs: TEST_METER_VALUES_INTERVAL_MS,
          rootSeed: 42,
          voltageNoise: false,
        })
        return { currentA: sample.currentA, powerW: sample.powerW }
      }
      const baseline = runOnce(flatProfile)
      const withPF = runOnce(flatProfileWithPF)
      assert.strictEqual(
        baseline.currentA,
        withPF.currentA,
        'DC powerFactor=0.7 must produce identical current to DC without powerFactor'
      )
      assert.strictEqual(
        baseline.powerW,
        withPF.powerW,
        'DC powerFactor=0.7 must produce identical power to DC without powerFactor'
      )
    })
  })

  await describe("rampShape 'sigmoid'", async () => {
    await it('should pin f(0)=0, f(rampUpDurationMs)=1, and f(midpoint)=0.5 within ±0.01', () => {
      const sigmoidProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
        rampShape: 'sigmoid',
      }
      const rampUpDurationMs = 60000
      const { connectorStatus, context, sessions } = buildContext({
        currentType: CurrentType.AC,
        evseMaxPowerW: 7400,
        numberOfPhases: 1,
        voltageOut: Voltage.VOLTAGE_230,
      })
      const session = createSessionOrFail(context, {
        connectorId: 1,
        now: 0,
        profiles: [sigmoidProfile],
        rampUpDurationMs,
        rootSeed: 42,
        transactionId: 1,
      })
      sessions.set(1, session)
      const powerAtSocConstant = (nowMs: number): number => {
        session.socPercent = 30
        return computeCoherentSample(context, connectorStatus, session, {
          intervalMs: 1,
          nowMs,
          rootSeed: 42,
          voltageNoise: false,
        }).powerW
      }
      const fullPower = powerAtSocConstant(rampUpDurationMs)
      const atStart = powerAtSocConstant(0)
      const atQuarter = powerAtSocConstant(rampUpDurationMs / 4)
      const atMid = powerAtSocConstant(rampUpDurationMs / 2)
      const atThreeQuarter = powerAtSocConstant((3 * rampUpDurationMs) / 4)
      const atEnd = powerAtSocConstant(rampUpDurationMs)
      assert.strictEqual(atStart, 0, 'sigmoid must be 0 at t=0 exactly')
      assert.ok(
        Math.abs(atMid / fullPower - 0.5) < 0.01,
        `sigmoid must be 0.5 at midpoint: got ${(atMid / fullPower).toString()}`
      )
      assert.ok(
        Math.abs(atEnd / fullPower - 1) < 1e-9,
        `sigmoid must be 1 at t=rampUpDurationMs: got ${(atEnd / fullPower).toString()}`
      )
      // Interior curvature: sigmoid diverges from linear at the quarter
      // points. Linear would emit 0.25 and 0.75 of fullPower; sigmoid
      // (k=10) emits about 0.07 and 0.93 (analytical value from the
      // shift-scale logistic with SIGMOID_STEEPNESS=10). The tolerance
      // 0.05 is well below the ~0.18 gap between sigmoid and linear at
      // these points, so a silent revert of the sigmoid branch back to
      // a linear ramp shape would fail this assertion.
      assert.ok(
        atQuarter / fullPower < 0.15,
        `sigmoid must curve below 0.15 at t=rampUpDurationMs/4 (linear would emit 0.25): got ${(atQuarter / fullPower).toString()}`
      )
      assert.ok(
        atThreeQuarter / fullPower > 0.85,
        `sigmoid must curve above 0.85 at t=3*rampUpDurationMs/4 (linear would emit 0.75): got ${(atThreeQuarter / fullPower).toString()}`
      )
    })

    await it('should preserve linear baseline when rampShape is absent or explicit linear', () => {
      const flatProfile: EvProfile = {
        ...baseProfile,
        chargingCurve: [
          { powerFraction: 1, socPercent: 0 },
          { powerFraction: 1, socPercent: 100 },
        ],
      }
      const explicitLinearProfile: EvProfile = { ...flatProfile, rampShape: 'linear' }
      const rampUpDurationMs = 60000
      const runOnce = (profile: EvProfile): number[] => {
        const { connectorStatus, context, sessions } = buildContext({
          currentType: CurrentType.AC,
          evseMaxPowerW: 7400,
          numberOfPhases: 1,
          voltageOut: Voltage.VOLTAGE_230,
        })
        const session = createSessionOrFail(context, {
          connectorId: 1,
          now: 0,
          profiles: [profile],
          rampUpDurationMs,
          rootSeed: 42,
          transactionId: 1,
        })
        sessions.set(1, session)
        const samples: number[] = []
        for (const nowMs of [
          0,
          rampUpDurationMs / 4,
          rampUpDurationMs / 2,
          (rampUpDurationMs * 3) / 4,
          rampUpDurationMs,
        ]) {
          session.socPercent = 30
          samples.push(
            computeCoherentSample(context, connectorStatus, session, {
              intervalMs: 1,
              nowMs,
              rootSeed: 42,
              voltageNoise: false,
            }).powerW
          )
        }
        return samples
      }
      const absentSamples = runOnce(flatProfile)
      const explicitSamples = runOnce(explicitLinearProfile)
      assert.deepStrictEqual(
        absentSamples,
        explicitSamples,
        'absent rampShape must produce identical ramp curve to explicit linear'
      )
      const fullPower = absentSamples[4]
      assert.ok(fullPower > 0, 'full power must be reached at t=rampUpDurationMs')
      const quarterRatio = absentSamples[1] / fullPower
      const midRatio = absentSamples[2] / fullPower
      const threeQuarterRatio = absentSamples[3] / fullPower
      // Tolerance covers the two-decimal rounding applied to the emitted
      // powerW at each sample (roundedV × roundedCurrent × phases → 2 dp).
      const rampTolerance = 0.001
      assert.ok(
        Math.abs(quarterRatio - 0.25) < rampTolerance,
        `linear ramp must be 0.25 at t=T/4: got ${quarterRatio.toString()}`
      )
      assert.ok(
        Math.abs(midRatio - 0.5) < rampTolerance,
        `linear ramp must be 0.5 at midpoint: got ${midRatio.toString()}`
      )
      assert.ok(
        Math.abs(threeQuarterRatio - 0.75) < rampTolerance,
        `linear ramp must be 0.75 at t=3T/4: got ${threeQuarterRatio.toString()}`
      )
    })
  })
})
