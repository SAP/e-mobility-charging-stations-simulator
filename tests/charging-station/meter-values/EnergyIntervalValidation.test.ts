/**
 * @file Tests for the interval-energy validation bound in OCPPServiceUtils.
 * @description Regression guard: the pending interval energy driving the
 *   validation duration choice must be captured before the energy register
 *   commit. A sample starting with zero pending energy must keep the
 *   energyInterval bound even when the committed reading makes the register
 *   diverge from the sampling interval.
 */

import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import type { ChargingStation } from '../../../src/charging-station/index.js'
import type { SampledValueTemplate } from '../../../src/types/index.js'

import { buildMeterValue } from '../../../src/charging-station/ocpp/OCPPServiceUtils.js'
import { MeterValueMeasurand, MeterValueUnit, OCPPVersion } from '../../../src/types/index.js'
import { logger } from '../../../src/utils/index.js'
import { standardCleanup } from '../../helpers/TestLifecycleHelpers.js'
import {
  TEST_CHARGING_STATION_BASE_NAME,
  TEST_TRANSACTION_ID,
} from '../ChargingStationTestConstants.js'
import { createMockChargingStation } from '../helpers/StationHelpers.js'

// Fixed 50 Wh template scaled by the 6x energy/nominal-interval ratio: the
// committed transaction-energy reading is exactly 50 Wh, while the emitted
// interval energy is pinned to 50 Wh through energyIntervalWhOverride.
const energyTemplate: SampledValueTemplate = {
  fluctuationPercent: 0,
  measurand: MeterValueMeasurand.ENERGY_ACTIVE_IMPORT_REGISTER,
  unit: MeterValueUnit.WATT_HOUR,
  value: '50',
}

await describe('EnergyIntervalValidation', async () => {
  let station: ChargingStation

  afterEach(() => {
    standardCleanup()
  })

  await it('should validate against the energyInterval bound when pending energy starts at zero', () => {
    const { station: s } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 1,
      stationInfo: {
        maximumPower: 11_000,
        ocppVersion: OCPPVersion.VERSION_201,
      },
    })
    station = s
    const connectorStatus = station.getConnectorStatus(1)
    assert.ok(connectorStatus != null)
    connectorStatus.MeterValues = [energyTemplate]
    connectorStatus.transactionId = TEST_TRANSACTION_ID
    connectorStatus.energyActiveImportRegisterValue = 0
    connectorStatus.transactionEnergyActiveImportRegisterValue = 0

    const errorMock = mock.method(logger, 'error', () => undefined)

    buildMeterValue(station, {
      identity: {
        energyElapsedInterval: 60_000,
        energyIntervalWhOverride: 50,
      },
      interval: 10_000,
      transactionId: TEST_TRANSACTION_ID,
    })

    assert.strictEqual(
      errorMock.mock.calls.length,
      0,
      'zero-pending sample must validate against the energyInterval bound, not the nominal-interval bound'
    )
    assert.strictEqual(
      connectorStatus.transactionEnergyActiveImportRegisterValue,
      50,
      'the committed reading must advance the transaction-energy register'
    )
  })
})
