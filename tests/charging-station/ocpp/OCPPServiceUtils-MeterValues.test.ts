/**
 * @file Tests for OCPPServiceUtils buildMeterValue
 * @description Verifies buildMeterValue resolves connectorId/evseId from transactionId
 *   and that getSampledValueTemplate handles EVSE-level and connector-level templates
 *
 * Covers:
 * - buildMeterValue — resolves connectorId from transactionId for OCPP 1.6
 * - buildMeterValue — resolves connectorId + evseId from transactionId for OCPP 2.0
 * - buildMeterValue — throws when transactionId not found
 * - getSampledValueTemplate — EVSE-level templates take priority over connector-level
 * - getSampledValueTemplate — merges connector templates when no EVSE-level templates
 * - clock-aligned register phase suppression — effective OCPP 2.0 output identity
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { ChargingStation } from '../../../src/charging-station/index.js'

import { addConfigurationKey, buildConfigKey } from '../../../src/charging-station/index.js'
import {
  assertMeterValueBuilderResult,
  buildClockAlignedConnectorMeterValue,
  buildMeterValue,
} from '../../../src/charging-station/ocpp/OCPPServiceUtils.js'
import {
  CurrentType,
  type MeterValue,
  MeterValueContext,
  MeterValueLocation,
  MeterValueMeasurand,
  MeterValuePhase,
  MeterValueUnit,
  OCPP20ComponentName,
  OCPP20LocationEnumType,
  OCPP20OptionalVariableName,
  OCPP20RequiredVariableName,
  OCPPVersion,
  type SampledValueTemplate,
  StandardParametersKey,
} from '../../../src/types/index.js'
import { Constants } from '../../../src/utils/index.js'
import { standardCleanup } from '../../helpers/TestLifecycleHelpers.js'
import {
  TEST_CHARGING_STATION_BASE_NAME,
  TEST_TRANSACTION_ID,
  TEST_TRANSACTION_ID_STRING,
} from '../ChargingStationTestConstants.js'
import { createMockChargingStation } from '../helpers/StationHelpers.js'

const energyTemplate: SampledValueTemplate = {
  measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
  unit: 'Wh',
  value: '0',
}

const socTemplate: SampledValueTemplate = {
  measurand: MeterValueMeasurand.STATE_OF_CHARGE,
  unit: 'Percent',
  value: '75',
}

const voltageTemplate: SampledValueTemplate = {
  measurand: MeterValueMeasurand.VOLTAGE,
  unit: 'V',
  value: '230',
}

const powerTemplate: SampledValueTemplate = {
  measurand: MeterValueMeasurand.POWER_ACTIVE_IMPORT,
  unit: 'W',
  value: '11000',
}

const currentTemplate: SampledValueTemplate = {
  measurand: MeterValueMeasurand.CURRENT_IMPORT,
  unit: 'A',
  value: '16',
}

await describe('buildMeterValue', async () => {
  let station: ChargingStation

  afterEach(() => {
    standardCleanup()
  })

  await it('should allow empty internal results but reject mixed version samples', () => {
    const emptyMeterValue: MeterValue = { sampledValue: [], timestamp: new Date() }
    assert.doesNotThrow(() => {
      assertMeterValueBuilderResult(emptyMeterValue, OCPPVersion.VERSION_201)
    })

    const mixedMeterValue = {
      sampledValue: [{ value: '1' }, { value: 1 }],
      timestamp: new Date(),
    } as unknown as MeterValue
    assert.throws(() => {
      assertMeterValueBuilderResult(mixedMeterValue, OCPPVersion.VERSION_201)
    }, /do not match OCPP 2\.0\.1/u)
  })

  await describe('OCPP 1.6', async () => {
    beforeEach(() => {
      const { station: s } = createMockChargingStation({
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        connectorsCount: 1,
        stationInfo: { ocppVersion: OCPPVersion.VERSION_16 },
        websocketPingInterval: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS,
      })
      station = s
      const connectorStatus = station.getConnectorStatus(1)
      if (connectorStatus != null) {
        connectorStatus.MeterValues = [energyTemplate]
        connectorStatus.transactionId = TEST_TRANSACTION_ID
      }
    })

    await it('should resolve connectorId from transactionId and build meter value', () => {
      const meterValue = buildMeterValue(station, {
        interval: 0,
        transactionId: TEST_TRANSACTION_ID,
      })

      assert.ok(meterValue.timestamp instanceof Date)
      assert.ok(Array.isArray(meterValue.sampledValue))
    })

    await it('should project OCPP 1.6 DC inlet register energy', () => {
      assert.ok(station.stationInfo != null)
      station.stationInfo.conversionEfficiency = 0.8
      station.stationInfo.currentOutType = CurrentType.DC
      const connectorStatus = station.getConnectorStatus(1)
      assert.ok(connectorStatus != null)
      connectorStatus.energyActiveImportRegisterValue = 800
      connectorStatus.transactionEnergyActiveImportRegisterValue = 800
      connectorStatus.MeterValues = [
        {
          fluctuationPercent: 0,
          location: MeterValueLocation.INLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          unit: MeterValueUnit.WATT_HOUR,
        },
      ]

      const meterValue = buildMeterValue(station, {
        interval: 0,
        transactionId: TEST_TRANSACTION_ID,
      })

      assert.strictEqual(meterValue.sampledValue[0]?.value, '1000')
    })

    await it('should throw when transactionId not found', () => {
      assert.throws(
        () => buildMeterValue(station, { interval: 0, transactionId: 999 }),
        (error: Error) => {
          assert.ok(error.message.includes('no connector found'))
          return true
        }
      )
    })
  })

  await describe('OCPP 2.0', async () => {
    beforeEach(() => {
      const { station: s } = createMockChargingStation({
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        connectorsCount: 1,
        evseConfiguration: { evsesCount: 1 },
        stationInfo: { ocppVersion: OCPPVersion.VERSION_201 },
        websocketPingInterval: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS,
      })
      station = s
      const connectorStatus = station.getConnectorStatus(1)
      if (connectorStatus != null) {
        connectorStatus.MeterValues = [energyTemplate]
        connectorStatus.transactionId = TEST_TRANSACTION_ID_STRING
      }
    })

    await it('should resolve connectorId and evseId from transactionId', () => {
      const meterValue = buildMeterValue(station, {
        interval: 0,
        transactionId: TEST_TRANSACTION_ID_STRING,
      })

      assert.ok(meterValue.timestamp instanceof Date)
      assert.ok(Array.isArray(meterValue.sampledValue))
    })

    await it('should throw when transactionId not found', () => {
      assert.throws(
        () => buildMeterValue(station, { interval: 0, transactionId: 'unknown-tx' }),
        (error: Error) => {
          assert.ok(error.message.includes('no connector'))
          return true
        }
      )
    })

    await it('should use EVSE-level MeterValues templates when available', () => {
      const evseStatus = station.getEvseStatus(1)
      if (evseStatus != null) {
        evseStatus.MeterValues = [energyTemplate]
        // Clear connector-level templates to prove EVSE-level is used
        for (const connectorStatus of evseStatus.connectors.values()) {
          connectorStatus.MeterValues = []
        }
      }

      const meterValue = buildMeterValue(station, {
        interval: 0,
        transactionId: TEST_TRANSACTION_ID_STRING,
      })

      assert.ok(meterValue.timestamp instanceof Date)
      assert.ok(Array.isArray(meterValue.sampledValue))
      assert.ok(
        meterValue.sampledValue.length > 0,
        'should have sampled values from EVSE-level template'
      )
    })

    await it('should merge connector templates when no EVSE-level templates', () => {
      const evseStatus = station.getEvseStatus(1)
      if (evseStatus != null) {
        evseStatus.MeterValues = undefined
      }

      const meterValue = buildMeterValue(station, {
        interval: 0,
        transactionId: TEST_TRANSACTION_ID_STRING,
      })

      assert.ok(meterValue.timestamp instanceof Date)
      assert.ok(Array.isArray(meterValue.sampledValue))
      assert.ok(
        meterValue.sampledValue.length > 0,
        'should have sampled values from connector templates'
      )
    })

    await it('should treat physical DC energy as output-side when advancing the station main register', () => {
      const advanceAtLocation = (location: MeterValueLocation): number => {
        const { station: testStation } = createMockChargingStation({
          baseName: TEST_CHARGING_STATION_BASE_NAME,
          connectorsCount: 1,
          evseConfiguration: { evsesCount: 1 },
          stationInfo: { ocppVersion: OCPPVersion.VERSION_201 },
          websocketPingInterval: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS,
        })
        assert.ok(testStation.stationInfo != null)
        testStation.stationInfo.conversionEfficiency = 0.8
        testStation.stationInfo.currentOutType = CurrentType.DC
        const connectorStatus = testStation.getConnectorStatus(1)
        assert.ok(connectorStatus != null)
        connectorStatus.energyActiveImportRegisterValue = 0
        connectorStatus.transactionEnergyActiveImportRegisterValue = 0
        connectorStatus.transactionId = TEST_TRANSACTION_ID_STRING
        connectorStatus.MeterValues = [
          {
            fluctuationPercent: 0,
            location,
            measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
            unit: 'Wh',
            value: '1000',
          },
        ]

        buildMeterValue(testStation, {
          interval: 3_600_000,
          transactionId: TEST_TRANSACTION_ID_STRING,
        })

        return (
          testStation.getEvseStatus(0)?.connectors.get(0)?.energyActiveImportRegisterValue ?? -1
        )
      }

      assert.strictEqual(advanceAtLocation(MeterValueLocation.INLET), 1250)
      assert.strictEqual(advanceAtLocation(MeterValueLocation.OUTLET), 1250)
    })

    await it('should not re-emit DC inlet interval energy without new consumption', () => {
      assert.ok(station.stationInfo != null)
      station.stationInfo.currentOutType = CurrentType.DC
      station.stationInfo.conversionEfficiency = 0.8
      const connector = station.getConnectorStatus(1)
      assert.ok(connector != null)
      connector.energyActiveImportRegisterValue = 100
      connector.transactionEnergyActiveImportRegisterValue = 100
      connector.MeterValues = [
        {
          location: MeterValueLocation.INLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL,
          unit: MeterValueUnit.WATT_HOUR,
          value: '0',
        },
      ]
      addConfigurationKey(
        station,
        buildConfigKey(OCPP20ComponentName.AlignedDataCtrlr, OCPP20RequiredVariableName.Measurands),
        MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_INTERVAL,
        undefined,
        { overwrite: true }
      )
      const values = [1000, 2000].map(timestamp => {
        const meterValue = buildClockAlignedConnectorMeterValue(
          station,
          {
            connectorId: 1,
            evseId: 1,
            timestamp: new Date(timestamp),
            transactionId: TEST_TRANSACTION_ID_STRING,
          },
          0,
          buildConfigKey(
            OCPP20ComponentName.AlignedDataCtrlr,
            OCPP20RequiredVariableName.Measurands
          ),
          MeterValueContext.SAMPLE_CLOCK
        )
        return meterValue.sampledValue.map(sample => sample.value)
      })
      assert.deepStrictEqual(values, [[125], [0]])
    })

    await it('should preserve physical energy when consuming a multiplied snapshot baseline', () => {
      const template: SampledValueTemplate = {
        measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
        unit: MeterValueUnit.WATT_HOUR,
        unitOfMeasure: { multiplier: 1, unit: MeterValueUnit.WATT_HOUR },
      }

      const meterValue = buildClockAlignedConnectorMeterValue(
        station,
        {
          connectorId: 1,
          evseId: 1,
          sampledValueBaseline: [
            {
              location: OCPP20LocationEnumType.Outlet,
              measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
              unitOfMeasure: { multiplier: -1, unit: MeterValueUnit.KILO_WATT_HOUR },
              value: 2,
            },
          ],
          sampledValueTemplates: [template],
          transactionId: TEST_TRANSACTION_ID_STRING,
        },
        60_000,
        undefined,
        MeterValueContext.SAMPLE_CLOCK
      )

      assert.strictEqual(meterValue.sampledValue[0]?.value, 20)
      assert.deepStrictEqual(meterValue.sampledValue[0]?.unitOfMeasure, {
        multiplier: 1,
        unit: MeterValueUnit.WATT_HOUR,
      })
    })

    await it('should preserve native unit descriptor families during snapshot phase suppression', () => {
      addConfigurationKey(
        station,
        buildConfigKey(
          OCPP20ComponentName.SampledDataCtrlr,
          OCPP20OptionalVariableName.RegisterValuesWithoutPhases
        ),
        'true',
        undefined,
        { overwrite: true }
      )
      const templates = ['sensor-a', 'sensor-b'].map((vendorId, index) => ({
        measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
        phase: index === 0 ? MeterValuePhase.L1_N : MeterValuePhase.L2_N,
        unit: MeterValueUnit.WATT_HOUR,
        unitOfMeasure: {
          customData: { vendorId },
          multiplier: index,
          unit: MeterValueUnit.WATT_HOUR,
        },
      })) as SampledValueTemplate[]

      const meterValue = buildClockAlignedConnectorMeterValue(
        station,
        {
          connectorId: 1,
          energyRegisterWhOverride: 100,
          evseId: 1,
          sampledValueBaseline: [],
          sampledValueTemplates: templates,
          transactionId: TEST_TRANSACTION_ID_STRING,
        },
        60_000,
        undefined,
        MeterValueContext.SAMPLE_CLOCK
      )

      assert.deepStrictEqual(
        meterValue.sampledValue.map(sample => [
          sample.unitOfMeasure?.customData?.vendorId,
          sample.unitOfMeasure?.multiplier,
          sample.phase,
          sample.value,
        ]),
        [
          ['sensor-a', 0, undefined, 100],
          ['sensor-b', 1, undefined, 10],
        ]
      )
    })

    await it('should suppress register phases by effective OCPP 2.0 output identity', () => {
      addConfigurationKey(
        station,
        buildConfigKey(
          OCPP20ComponentName.SampledDataCtrlr,
          OCPP20OptionalVariableName.RegisterValuesWithoutPhases
        ),
        'true',
        undefined,
        { overwrite: true }
      )
      const sensorA = { channel: { label: 'main', number: 1 }, vendorId: 'sensor-a' }
      const reorderedSensorA = Object.assign(
        {},
        { vendorId: 'sensor-a' },
        { channel: Object.assign({}, { number: 1 }, { label: 'main' }) }
      )
      const templates = [
        {
          context: MeterValueContext.SAMPLE_PERIODIC,
          customData: reorderedSensorA,
          format: 'Raw',
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
        },
        {
          context: MeterValueContext.TRANSACTION_BEGIN,
          customData: sensorA,
          format: 'SignedData',
          location: MeterValueLocation.OUTLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.WATT_HOUR,
        },
        {
          context: MeterValueContext.TRANSACTION_END,
          customData: sensorA,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L3_N,
        },
        {
          customData: sensorA,
          location: MeterValueLocation.INLET,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L1_N,
        },
        {
          customData: sensorA,
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L2_N,
          unit: MeterValueUnit.KILO_WATT_HOUR,
        },
        {
          customData: { vendorId: 'sensor-b' },
          measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
          phase: MeterValuePhase.L3_N,
        },
      ] as unknown as SampledValueTemplate[]

      const meterValue = buildClockAlignedConnectorMeterValue(
        station,
        {
          connectorId: 1,
          energyRegisterWhOverride: 6000,
          evseId: 1,
          sampledValueBaseline: [],
          sampledValueTemplates: templates,
        },
        60_000,
        undefined,
        MeterValueContext.SAMPLE_CLOCK
      )

      assert.strictEqual(meterValue.sampledValue.length, 4)
      assert.ok(
        meterValue.sampledValue.every(
          sample =>
            sample.context === MeterValueContext.SAMPLE_CLOCK &&
            sample.phase == null &&
            !('format' in sample)
        )
      )
      assert.deepStrictEqual(
        meterValue.sampledValue
          .map(sample =>
            [sample.customData?.vendorId, sample.location, sample.unitOfMeasure?.unit].join('|')
          )
          .sort(),
        [
          `sensor-a|${MeterValueLocation.INLET}|${MeterValueUnit.WATT_HOUR}`,
          `sensor-a|${MeterValueLocation.OUTLET}|${MeterValueUnit.KILO_WATT_HOUR}`,
          `sensor-a|${MeterValueLocation.OUTLET}|${MeterValueUnit.WATT_HOUR}`,
          `sensor-b|${MeterValueLocation.OUTLET}|${MeterValueUnit.WATT_HOUR}`,
        ].sort()
      )
    })
  })

  // Builder output tests — version-parameterized
  const VERSIONS = [
    { transactionId: TEST_TRANSACTION_ID, useEvses: false, version: OCPPVersion.VERSION_16 },
    { transactionId: TEST_TRANSACTION_ID_STRING, useEvses: true, version: OCPPVersion.VERSION_201 },
  ] as const

  for (const { transactionId, useEvses, version } of VERSIONS) {
    await describe(`builder output — ${version}`, async () => {
      const createStation = (templates: SampledValueTemplate[]): ChargingStation => {
        const opts = useEvses
          ? {
              baseName: TEST_CHARGING_STATION_BASE_NAME,
              connectorsCount: 1,
              evseConfiguration: { evsesCount: 1 },
              stationInfo: { ocppVersion: version },
              websocketPingInterval: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS,
            }
          : {
              baseName: TEST_CHARGING_STATION_BASE_NAME,
              connectorsCount: 1,
              stationInfo: { ocppVersion: version },
              websocketPingInterval: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS,
            }
        const { station: s } = createMockChargingStation(opts)
        const connectorStatus = s.getConnectorStatus(1)
        if (connectorStatus != null) {
          connectorStatus.MeterValues = templates
          connectorStatus.transactionId = transactionId
        }
        return s
      }

      await it('should propagate context to all sampled values', () => {
        // Arrange
        const s = createStation([energyTemplate])

        // Act
        const meterValue = buildMeterValue(s, {
          context: MeterValueContext.TRANSACTION_BEGIN,
          interval: 0,
          transactionId,
        })

        // Assert
        for (const sampledValue of meterValue.sampledValue) {
          assert.strictEqual(sampledValue.context, MeterValueContext.TRANSACTION_BEGIN)
        }
      })

      await it('should build sampled values in correct measurand order', () => {
        // Arrange
        const s = createStation([
          socTemplate,
          voltageTemplate,
          powerTemplate,
          currentTemplate,
          energyTemplate,
        ])
        addConfigurationKey(
          s,
          StandardParametersKey.MeterValuesSampledData,
          'SoC,Voltage,Power.Active.Import,Current.Import,Energy.Active.Import.Register'
        )

        // Act
        const meterValue = buildMeterValue(s, { interval: 0, transactionId })

        // Assert
        const measurands = meterValue.sampledValue.map(sv => sv.measurand)
        const socIdx = measurands.indexOf(MeterValueMeasurand.STATE_OF_CHARGE)
        const voltageIdx = measurands.indexOf(MeterValueMeasurand.VOLTAGE)
        const powerIdx = measurands.indexOf(MeterValueMeasurand.POWER_ACTIVE_IMPORT)
        const currentIdx = measurands.indexOf(MeterValueMeasurand.CURRENT_IMPORT)
        const energyIdx = measurands.indexOf(MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER)
        assert.ok(socIdx < voltageIdx, 'SoC should come before Voltage')
        assert.ok(voltageIdx < powerIdx, 'Voltage should come before Power')
        assert.ok(powerIdx < currentIdx, 'Power should come before Current')
        assert.ok(currentIdx < energyIdx, 'Current should come before Energy')
      })

      await it('should produce version-specific sampled value format', () => {
        // Arrange
        const s = createStation([energyTemplate])

        // Act
        const meterValue = buildMeterValue(s, { interval: 0, transactionId })

        // Assert
        assert.ok(meterValue.sampledValue.length > 0, 'should have at least one sampled value')
        const sampledValue = meterValue.sampledValue[0]
        if (version === OCPPVersion.VERSION_16) {
          assert.strictEqual(typeof sampledValue.value, 'string')
          assert.ok('unit' in sampledValue)
        } else {
          assert.strictEqual(typeof sampledValue.value, 'number')
          assert.ok('unitOfMeasure' in sampledValue)
        }
      })
    })
  }
})
