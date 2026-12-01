/**
 * @file Tests for OCPP16ResponseService — StartTransaction and StopTransaction
 * @description Verifies the StartTransaction (§5.14) and StopTransaction (§5.16)
 * response handlers for OCPP 1.6, covering accepted/rejected authorization flows,
 * reservation handling, connector state mutations, and transaction lifecycle.
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import type { ChargingStation } from '../../../../src/charging-station/index.js'
import type { OCPP16ResponseService } from '../../../../src/charging-station/ocpp/1.6/OCPP16ResponseService.js'
import type {
  OCPP16StartTransactionRequest,
  OCPP16StartTransactionResponse,
  OCPP16StopTransactionRequest,
  OCPP16StopTransactionResponse,
} from '../../../../src/types/index.js'

import { OCPP16ServiceUtils } from '../../../../src/charging-station/ocpp/1.6/OCPP16ServiceUtils.js'
import {
  OCPP16AuthorizationStatus,
  OCPP16MeterValueUnit,
  OCPP16RequestCommand,
} from '../../../../src/types/index.js'
import { logger } from '../../../../src/utils/index.js'
import {
  setupConnectorWithTransaction,
  standardCleanup,
} from '../../../helpers/TestLifecycleHelpers.js'
import { TEST_ID_TAG, TEST_RESERVATION_EXPIRY_MS } from '../../ChargingStationTestConstants.js'
import { createOCPP16ResponseTestContext, setMockRequestHandler } from './OCPP16TestUtils.js'

await describe('OCPP16ResponseService — StartTransaction and StopTransaction', async () => {
  let station: ChargingStation
  let responseService: OCPP16ResponseService

  beforeEach(() => {
    const ctx = createOCPP16ResponseTestContext()
    station = ctx.station
    station.isStopping = () => false
    responseService = ctx.responseService

    // Mock requestHandler so OCPP requests (StatusNotification, MeterValues) resolve
    setMockRequestHandler(station, async () => Promise.resolve({}))

    // Mock startMeterValues/stopMeterValues to avoid real timer setup
    mock.method(OCPP16ServiceUtils, 'startUpdatedMeterValues', () => {
      /* noop */
    })
    mock.method(OCPP16ServiceUtils, 'stopUpdatedMeterValues', () => {
      /* noop */
    })

    // Add MeterValues template required by buildTransactionBeginMeterValue
    for (const { connectorId } of station.iterateConnectors(true)) {
      const connectorStatus = station.getConnectorStatus(connectorId)
      if (connectorStatus != null) {
        connectorStatus.MeterValues = [{ unit: OCPP16MeterValueUnit.WATT_HOUR, value: '0' }]
      }
    }
  })

  afterEach(() => {
    standardCleanup()
  })

  // ─── handleResponseStartTransaction (§5.14) ──────────────────────────

  await describe('handleResponseStartTransaction', async () => {
    // @spec §5.14 — TC_003_CS
    await it('should store transactionId on connector when idTagInfo is Accepted', async () => {
      // Arrange
      const connectorId = 1
      const transactionId = 42
      const requestPayload: OCPP16StartTransactionRequest = {
        connectorId,
        idTag: TEST_ID_TAG,
        meterStart: 0,
        timestamp: new Date(),
      }
      const responsePayload: OCPP16StartTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.ACCEPTED },
        transactionId,
      }

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.START_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert
      const connectorStatus = station.getConnectorStatus(connectorId)
      if (connectorStatus == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorStatus.transactionId, transactionId)
      assert.strictEqual(connectorStatus.transactionStarted, true)
      assert.strictEqual(connectorStatus.transactionIdTag, TEST_ID_TAG)
      assert.strictEqual(connectorStatus.transactionEnergyActiveImportRegisterValue, 0)
    })

    // @spec §5.14 — TC_004_CS
    await it('should reset connector when idTagInfo is not Accepted', async () => {
      // Arrange
      const connectorId = 1
      const requestPayload: OCPP16StartTransactionRequest = {
        connectorId,
        idTag: TEST_ID_TAG,
        meterStart: 0,
        timestamp: new Date(),
      }
      const responsePayload: OCPP16StartTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.BLOCKED },
        transactionId: 99,
      }

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.START_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert — connector should be reset (no transactionId)
      const connectorStatus = station.getConnectorStatus(connectorId)
      if (connectorStatus == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorStatus.transactionStarted, false)
      assert.strictEqual(connectorStatus.transactionId, undefined)
    })

    // @spec §5.14 — TC_010_CS
    await it('should clear reservation after accepted start with reservationId', async () => {
      // Arrange
      const connectorId = 1
      const reservationId = 5
      const connectorStatus = station.getConnectorStatus(connectorId)
      if (connectorStatus != null) {
        connectorStatus.reservation = {
          connectorId,
          expiryDate: new Date(Date.now() + TEST_RESERVATION_EXPIRY_MS),
          idTag: TEST_ID_TAG,
          reservationId,
        }
      }
      const requestPayload: OCPP16StartTransactionRequest = {
        connectorId,
        idTag: TEST_ID_TAG,
        meterStart: 0,
        reservationId,
        timestamp: new Date(),
      }
      const responsePayload: OCPP16StartTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.ACCEPTED },
        transactionId: 100,
      }

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.START_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert — reservation should be cleared
      const connectorAfter = station.getConnectorStatus(connectorId)
      if (connectorAfter == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorAfter.reservation, undefined)
      assert.strictEqual(connectorAfter.transactionId, 100)
      assert.strictEqual(connectorAfter.transactionStarted, true)
    })

    await it('should set transactionStarted and transactionStart on Accepted response', async () => {
      // Arrange
      const connectorId = 1
      const requestTimestamp = new Date('2025-01-01T12:00:00Z')
      const requestPayload: OCPP16StartTransactionRequest = {
        connectorId,
        idTag: TEST_ID_TAG,
        meterStart: 500,
        timestamp: requestTimestamp,
      }
      const responsePayload: OCPP16StartTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.ACCEPTED },
        transactionId: 7,
      }

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.START_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert
      const connectorStatus = station.getConnectorStatus(connectorId)
      if (connectorStatus == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorStatus.transactionStarted, true)
      assert.deepStrictEqual(connectorStatus.transactionStart, requestTimestamp)
    })

    await it('should reset connector on rejected with Invalid status', async () => {
      // Arrange
      const connectorId = 1
      const requestPayload: OCPP16StartTransactionRequest = {
        connectorId,
        idTag: 'INVALID-TAG',
        meterStart: 0,
        timestamp: new Date(),
      }
      const responsePayload: OCPP16StartTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.INVALID },
        transactionId: 55,
      }

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.START_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert — connector should be reset
      const connectorStatus = station.getConnectorStatus(connectorId)
      if (connectorStatus == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorStatus.transactionStarted, false)
      assert.strictEqual(connectorStatus.transactionId, undefined)
      assert.strictEqual(connectorStatus.transactionIdTag, undefined)
    })
  })

  // ─── handleResponseStopTransaction (§5.16) ───────────────────────────

  await describe('handleResponseStopTransaction', async () => {
    // @spec §5.16 — TC_068_CS
    await it('should reset connector and log when idTagInfo is present', async () => {
      // Arrange
      setupConnectorWithTransaction(station, 1, { transactionId: 200 })
      const requestPayload: OCPP16StopTransactionRequest = {
        meterStop: 1000,
        timestamp: new Date(),
        transactionId: 200,
      }
      const responsePayload: OCPP16StopTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.ACCEPTED },
      }

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.STOP_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert — connector should be reset after stop
      const connectorStatus = station.getConnectorStatus(1)
      if (connectorStatus == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorStatus.transactionStarted, false)
      assert.strictEqual(connectorStatus.transactionId, undefined)
    })

    // @spec §5.16 — TC_072_CS
    await it('should reset connector without error when idTagInfo is absent', async () => {
      // Arrange
      setupConnectorWithTransaction(station, 1, { transactionId: 300 })
      const requestPayload: OCPP16StopTransactionRequest = {
        meterStop: 2000,
        timestamp: new Date(),
        transactionId: 300,
      }
      const responsePayload: OCPP16StopTransactionResponse = {}

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.STOP_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert — connector should still be reset
      const connectorStatus = station.getConnectorStatus(1)
      if (connectorStatus == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorStatus.transactionStarted, false)
      assert.strictEqual(connectorStatus.transactionId, undefined)
    })

    await it('should clear transactionIdTag and energy register after stop', async () => {
      // Arrange
      setupConnectorWithTransaction(station, 1, {
        energyImport: 5000,
        idTag: 'MY-TAG',
        transactionId: 400,
      })
      const requestPayload: OCPP16StopTransactionRequest = {
        meterStop: 5000,
        timestamp: new Date(),
        transactionId: 400,
      }
      const responsePayload: OCPP16StopTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.ACCEPTED },
      }

      // Act
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.STOP_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert
      const connectorStatus = station.getConnectorStatus(1)
      if (connectorStatus == null) {
        assert.fail('Expected connector to be defined')
      }
      assert.strictEqual(connectorStatus.transactionStarted, false)
      assert.strictEqual(connectorStatus.transactionId, undefined)
      assert.strictEqual(connectorStatus.transactionIdTag, undefined)
      assert.strictEqual(connectorStatus.transactionEnergyActiveImportRegisterValue, 0)
      assert.strictEqual(connectorStatus.transactionRemoteStarted, false)
    })

    await it('should not throw when transactionId does not match any connector', async () => {
      // Arrange — no active transaction on any connector
      const requestPayload: OCPP16StopTransactionRequest = {
        meterStop: 0,
        timestamp: new Date(),
        transactionId: 99999,
      }
      const responsePayload: OCPP16StopTransactionResponse = {
        idTagInfo: { status: OCPP16AuthorizationStatus.ACCEPTED },
      }

      // Act — should not throw, just log error and return
      const warnMock = mock.method(logger, 'warn')
      await responseService.responseHandler(
        station,
        OCPP16RequestCommand.STOP_TRANSACTION,
        responsePayload,
        requestPayload
      )

      // Assert: the handler warned exactly once (non-matching transactionId)
      assert.strictEqual(warnMock.mock.callCount(), 1)
    })
  })
})
