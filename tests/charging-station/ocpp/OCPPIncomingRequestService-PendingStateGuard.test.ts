/**
 * @file Tests for the pending-state dispatch guard in OCPPIncomingRequestService
 * @description Pins the security guard in `handleIncomingRequest`: while the
 *   station is in pending state under strict OCPP compliance, incoming requests
 *   listed in `pendingStateBlockedCommands` must be rejected with SECURITY_ERROR
 *   instead of being dispatched to their handler.
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { ChargingStation } from '../../../src/charging-station/index.js'

import { OCPP16IncomingRequestService } from '../../../src/charging-station/ocpp/1.6/OCPP16IncomingRequestService.js'
import { OCPPError } from '../../../src/exception/index.js'
import {
  ErrorType,
  OCPP16IncomingRequestCommand,
  RegistrationStatusEnumType,
} from '../../../src/types/index.js'
import { standardCleanup } from '../../helpers/TestLifecycleHelpers.js'
import { createMockChargingStation } from '../helpers/StationHelpers.js'

await describe('OCPPIncomingRequestService — pending-state dispatch guard', async () => {
  let service: OCPP16IncomingRequestService
  let station: ChargingStation

  beforeEach(() => {
    service = new OCPP16IncomingRequestService()
    ;({ station } = createMockChargingStation({
      bootNotificationStatus: RegistrationStatusEnumType.PENDING,
      stationInfo: { ocppStrictCompliance: true },
    }))
  })

  afterEach(() => {
    standardCleanup()
  })

  await it('should reject a blocked command with SECURITY_ERROR while the station is pending under strict compliance', async () => {
    await assert.rejects(
      service.incomingRequestHandler(
        station,
        'pending-state-guard-call',
        OCPP16IncomingRequestCommand.REMOTE_START_TRANSACTION,
        {}
      ),
      (error: unknown) => {
        assert.ok(error instanceof OCPPError)
        assert.strictEqual(error.code, ErrorType.SECURITY_ERROR)
        assert.match(error.message, /in pending state/)
        return true
      }
    )
  })
})
