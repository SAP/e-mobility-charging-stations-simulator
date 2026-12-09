/**
 * @file Tests for Helpers
 * @description Unit tests for charging station helper functions and utilities
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import {
  type ChargingStationNameTemplate,
  checkChargingStationState,
  checkConfiguration,
  checkStationInfoConnectorStatus,
  getBootConnectorStatus,
  getChargingStationChargingProfilesLimit,
  getChargingStationId,
  getHashId,
  getMaxConfiguredNumberOfConnectors,
  getMaxNumberOfEvses,
  getPhaseRotationValue,
  hasPendingReservation,
  hasPendingReservations,
  hasReservationExpired,
  pickConfiguredNumberOfConnectors,
  resetConnectorStatus,
  setChargingStationOptions,
  validateStationInfo,
} from '../../src/charging-station/Helpers.js'
import { getSingleChargingSchedule } from '../../src/charging-station/HelpersChargingProfile.js'
import {
  AvailabilityType,
  type ChargingProfile,
  ChargingProfileKindType,
  ChargingProfilePurposeType,
  ChargingRateUnitType,
  type ChargingSchedule,
  type ChargingStationInfo,
  type ChargingStationOptions,
  type ChargingStationTemplate,
  type ConnectorStatus,
  ConnectorStatusEnum,
  CurrentType,
  OCPPVersion,
  RecurrencyKindType,
  type Reservation,
} from '../../src/types/index.js'
import { logger } from '../../src/utils/index.js'
import { standardCleanup } from '../helpers/TestLifecycleHelpers.js'
import { TEST_CHARGING_STATION_BASE_NAME } from './ChargingStationTestConstants.js'
import {
  createMockChargingStation,
  createMockChargingStationTemplate,
} from './helpers/StationHelpers.js'

await describe('Helpers', async () => {
  let chargingStationTemplate: ChargingStationTemplate

  beforeEach(() => {
    chargingStationTemplate = createMockChargingStationTemplate(TEST_CHARGING_STATION_BASE_NAME)
  })

  afterEach(() => {
    standardCleanup()
  })

  // Helper to create test reservations with configurable expiry
  const createTestReservation = (expired = false): Reservation => ({
    connectorId: 1,
    expiryDate: new Date(Date.now() + (expired ? -60000 : 60000)),
    idTag: 'tag1',
    reservationId: 1,
  })

  await it('should return formatted charging station ID with index', () => {
    assert.strictEqual(
      getChargingStationId(1, chargingStationTemplate),
      `${TEST_CHARGING_STATION_BASE_NAME}-00001`
    )
  })

  await it('should return consistent hash ID for same template and index', () => {
    assert.strictEqual(
      getHashId(1, chargingStationTemplate),
      'b4b1e8ec4fca79091d99ea9a7ea5901548010e6c0e98be9296f604b9d68734444dfdae73d7d406b6124b42815214d088'
    )
  })

  await it('should reject property mutation on ChargingStationNameTemplate at compile time (Readonly contract)', () => {
    const nameTemplate: ChargingStationNameTemplate = {
      baseName: 'READONLY-STATION',
      fixedName: true,
      nameSuffix: '',
    }
    // @ts-expect-error - Readonly<Pick<...>> must prevent baseName mutation.
    // If the Readonly wrapper is silently removed from ChargingStationNameTemplate,
    // this directive becomes unused and typecheck (`tsc --noEmit`) fails with
    // "Unused '@ts-expect-error' directive", catching the regression at build time.
    nameTemplate.baseName = 'MUTATED'
    // Runtime tolerates the mutation (Readonly is compile-time only); the
    // compile-time directive above is the regression lock.
    assert.strictEqual(nameTemplate.baseName, 'MUTATED')
  })

  await it('should return baseName verbatim when fixedName is true', () => {
    const template = {
      baseName: 'DYNAMIC-STATION',
      fixedName: true,
    } satisfies Partial<ChargingStationTemplate>
    assert.strictEqual(
      getChargingStationId(1, template as ChargingStationTemplate),
      'DYNAMIC-STATION'
    )
  })

  await it('should append nameSuffix to the indexed id when fixedName is false', () => {
    const template = {
      baseName: 'CS',
      fixedName: false,
      nameSuffix: '-X',
    } satisfies Partial<ChargingStationTemplate>
    assert.strictEqual(getChargingStationId(7, template as ChargingStationTemplate), 'CS-00007-X')
  })

  await it('should derive charging station id from stationInfo identity fields', () => {
    // stationInfo satisfies the ChargingStationNameTemplate shape since it inherits baseName / fixedName / nameSuffix from the template type.
    const stationInfo = {
      baseName: 'INFO-STATION',
      fixedName: true,
    } satisfies Partial<ChargingStationInfo>
    assert.strictEqual(getChargingStationId(1, stationInfo as ChargingStationInfo), 'INFO-STATION')
  })

  await it('should honour chargingStationId override in getHashId', () => {
    const hashWithoutOverride = getHashId(1, chargingStationTemplate)
    const hashWithOverride = getHashId(1, chargingStationTemplate, 'OVERRIDDEN-ID')
    assert.notStrictEqual(hashWithoutOverride, hashWithOverride)
    // Passing the default-derived id explicitly must reproduce the default hash.
    assert.strictEqual(
      getHashId(1, chargingStationTemplate, getChargingStationId(1, chargingStationTemplate)),
      hashWithoutOverride
    )
  })

  await it('should produce distinct hash ids when identity options differ', () => {
    const baseId = getChargingStationId(1, chargingStationTemplate)
    const overriddenId = getChargingStationId(1, {
      ...chargingStationTemplate,
      baseName: 'OTHER',
    })
    assert.notStrictEqual(
      getHashId(1, chargingStationTemplate, baseId),
      getHashId(1, chargingStationTemplate, overriddenId)
    )
  })

  await describe('setChargingStationOptions', async () => {
    const buildStationInfo = (): ChargingStationInfo =>
      ({
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        hashId: 'placeholder',
        templateIndex: 0,
        templateName: 'test-template',
      }) as ChargingStationInfo

    await it('should return stationInfo unchanged when options are undefined', () => {
      const stationInfo = buildStationInfo()
      const before = { ...stationInfo }
      const result = setChargingStationOptions(stationInfo)
      assert.deepStrictEqual(result, before)
    })

    await it('should apply baseName override', () => {
      const options: ChargingStationOptions = { baseName: 'DYNAMIC' }
      const result = setChargingStationOptions(buildStationInfo(), options)
      assert.strictEqual(result.baseName, 'DYNAMIC')
    })

    await it('should apply fixedName override', () => {
      const options: ChargingStationOptions = { fixedName: true }
      const result = setChargingStationOptions(buildStationInfo(), options)
      assert.strictEqual(result.fixedName, true)
    })

    await it('should apply nameSuffix override', () => {
      const options: ChargingStationOptions = { nameSuffix: '-SUFFIX' }
      const result = setChargingStationOptions(buildStationInfo(), options)
      assert.strictEqual(result.nameSuffix, '-SUFFIX')
    })

    await it('should apply supervisionUser override', () => {
      const options: ChargingStationOptions = { supervisionUser: 'alice' }
      const result = setChargingStationOptions(buildStationInfo(), options)
      assert.strictEqual(result.supervisionUser, 'alice')
    })

    await it('should apply supervisionPassword override', () => {
      const options: ChargingStationOptions = { supervisionPassword: 'secret' }
      const result = setChargingStationOptions(buildStationInfo(), options)
      assert.strictEqual(result.supervisionPassword, 'secret')
    })

    await it('should not overwrite stationInfo fields when option value is undefined', () => {
      const stationInfo = buildStationInfo()
      stationInfo.baseName = 'KEEP-ME'
      stationInfo.supervisionUser = 'original'
      const result = setChargingStationOptions(stationInfo, {
        autoStart: true,
      })
      assert.strictEqual(result.baseName, 'KEEP-ME')
      assert.strictEqual(result.supervisionUser, 'original')
      assert.strictEqual(result.autoStart, true)
    })
  })

  await it('should throw when stationInfo is missing', () => {
    // Arrange
    // For validation edge cases, we need to manually create invalid states
    // since the factory is designed to create valid configurations
    const { station: stationNoInfo } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
    })
    stationNoInfo.stationInfo = undefined

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationNoInfo)
      },
      { message: /Missing charging station information/ }
    )
  })

  await it('should throw when stationInfo is empty object', () => {
    // Arrange
    // For validation edge cases, manually create empty stationInfo
    const { station: stationEmptyInfo } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
    })
    stationEmptyInfo.stationInfo = {} as ChargingStationInfo

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationEmptyInfo)
      },
      { message: /Missing charging station information/ }
    )
  })

  await it('should throw when chargingStationId is undefined', () => {
    // Arrange
    const { station: stationMissingId } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: { baseName: TEST_CHARGING_STATION_BASE_NAME, chargingStationId: undefined },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationMissingId)
      },
      { message: /Missing chargingStationId in stationInfo properties/ }
    )
  })

  await it('should throw when chargingStationId is empty string', () => {
    // Arrange
    const { station: stationEmptyId } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: { baseName: TEST_CHARGING_STATION_BASE_NAME, chargingStationId: '' },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationEmptyId)
      },
      { message: /Missing chargingStationId in stationInfo properties/ }
    )
  })

  await it('should throw when hashId is undefined', () => {
    // Arrange
    const { station: stationMissingHash } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: undefined,
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationMissingHash)
      },
      { message: /Missing hashId in stationInfo properties/ }
    )
  })

  await it('should throw when hashId is empty string', () => {
    // Arrange
    const { station: stationEmptyHash } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: '',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationEmptyHash)
      },
      { message: /Missing hashId in stationInfo properties/ }
    )
  })

  await it('should throw when templateIndex is undefined', () => {
    // Arrange
    const { station: stationMissingTemplate } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        templateIndex: undefined,
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationMissingTemplate)
      },
      { message: /Missing templateIndex in stationInfo properties/ }
    )
  })

  await it('should throw when templateIndex is zero', () => {
    // Arrange
    const { station: stationInvalidTemplate } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        templateIndex: 0,
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationInvalidTemplate)
      },
      { message: /Invalid templateIndex value in stationInfo properties/ }
    )
  })

  await it('should throw when templateName is undefined', () => {
    // Arrange
    const { station: stationMissingName } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        templateIndex: 1,
        templateName: undefined,
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationMissingName)
      },
      { message: /Missing templateName in stationInfo properties/ }
    )
  })

  await it('should throw when templateName is empty string', () => {
    // Arrange
    const { station: stationEmptyName } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        templateIndex: 1,
        templateName: '',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationEmptyName)
      },
      { message: /Missing templateName in stationInfo properties/ }
    )
  })

  await it('should throw when maximumPower is undefined', () => {
    // Arrange
    const { station: stationMissingPower } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        maximumPower: undefined,
        templateIndex: 1,
        templateName: 'test-template.json',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationMissingPower)
      },
      { message: /Missing maximumPower in stationInfo properties/ }
    )
  })

  await it('should throw when maximumPower is zero', () => {
    // Arrange
    const { station: stationInvalidPower } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        maximumPower: 0,
        templateIndex: 1,
        templateName: 'test-template.json',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationInvalidPower)
      },
      { message: /Invalid maximumPower value in stationInfo properties/ }
    )
  })

  await it('should throw when maximumAmperage is undefined', () => {
    // Arrange
    const { station: stationMissingAmperage } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        maximumAmperage: undefined,
        maximumPower: 12000,
        templateIndex: 1,
        templateName: 'test-template.json',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationMissingAmperage)
      },
      { message: /Missing maximumAmperage in stationInfo properties/ }
    )
  })

  await it('should throw when maximumAmperage is zero', () => {
    // Arrange
    const { station: stationInvalidAmperage } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        maximumAmperage: 0,
        maximumPower: 12000,
        templateIndex: 1,
        templateName: 'test-template.json',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationInvalidAmperage)
      },
      { message: /Invalid maximumAmperage value in stationInfo properties/ }
    )
  })

  await it('should pass validation with complete valid configuration', () => {
    // Arrange
    const { station: validStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        maximumAmperage: 16,
        maximumPower: 12000,
        templateIndex: 1,
        templateName: 'test-template.json',
      },
    })

    // Act & Assert
    assert.doesNotThrow(() => {
      validateStationInfo(validStation)
    })
  })

  await it('should throw for OCPP 2.0 without EVSE configuration', () => {
    // Arrange
    const { station: stationOcpp20 } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 0, // Ensure no EVSEs are created
      evseConfiguration: { evsesCount: 0 },
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        maximumAmperage: 16,
        maximumPower: 12000,
        ocppVersion: OCPPVersion.VERSION_20,
        templateIndex: 1,
        templateName: 'test-template.json',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationOcpp20)
      },
      {
        message:
          /requires at least one EVSE defined in the charging station template\/configuration/,
      }
    )
  })

  await it('should throw for OCPP 2.0.1 without EVSE configuration', () => {
    // Arrange
    const { station: stationOcpp201 } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 0, // Ensure no EVSEs are created
      evseConfiguration: { evsesCount: 0 },
      stationInfo: {
        baseName: TEST_CHARGING_STATION_BASE_NAME,
        chargingStationId: getChargingStationId(1, chargingStationTemplate),
        hashId: getHashId(1, chargingStationTemplate),
        maximumAmperage: 16,
        maximumPower: 12000,
        ocppVersion: OCPPVersion.VERSION_201,
        templateIndex: 1,
        templateName: 'test-template.json',
      },
    })

    // Act & Assert
    assert.throws(
      () => {
        validateStationInfo(stationOcpp201)
      },
      {
        message:
          /requires at least one EVSE defined in the charging station template\/configuration/,
      }
    )
  })

  await it('should return false and warn when station is not started or starting', t => {
    // Arrange
    const warnMock = t.mock.method(logger, 'warn')
    const { station: stationNotStarted } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      started: false,
      starting: false,
    })

    // Act
    const result = checkChargingStationState(stationNotStarted, 'log prefix |')

    // Assert
    assert.strictEqual(result, false)
    assert.strictEqual(warnMock.mock.calls.length, 1)
  })

  await it('should return true when station is starting', t => {
    // Arrange
    const warnMock = t.mock.method(logger, 'warn')
    const { station: stationStarting } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      started: false,
      starting: true,
    })

    // Act
    const result = checkChargingStationState(stationStarting, 'log prefix |')

    // Assert
    assert.strictEqual(result, true)
    assert.strictEqual(warnMock.mock.calls.length, 0)
  })

  await it('should return true when station is started', t => {
    // Arrange
    const warnMock = t.mock.method(logger, 'warn')
    const { station: stationStarted } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      started: true,
      starting: false,
    })

    // Act
    const result = checkChargingStationState(stationStarted, 'log prefix |')

    // Assert
    assert.strictEqual(result, true)
    assert.strictEqual(warnMock.mock.calls.length, 0)
  })

  await it('should return correct phase rotation value for connector and phase count', () => {
    assert.strictEqual(getPhaseRotationValue(0, 0), '0.RST')
    assert.strictEqual(getPhaseRotationValue(1, 0), '1.NotApplicable')
    assert.strictEqual(getPhaseRotationValue(2, 0), '2.NotApplicable')
    assert.strictEqual(getPhaseRotationValue(0, 1), '0.NotApplicable')
    assert.strictEqual(getPhaseRotationValue(1, 1), '1.NotApplicable')
    assert.strictEqual(getPhaseRotationValue(2, 1), '2.NotApplicable')
    assert.strictEqual(getPhaseRotationValue(0, 2), undefined)
    assert.strictEqual(getPhaseRotationValue(1, 2), undefined)
    assert.strictEqual(getPhaseRotationValue(2, 2), undefined)
    assert.strictEqual(getPhaseRotationValue(0, 3), '0.RST')
    assert.strictEqual(getPhaseRotationValue(1, 3), '1.RST')
    assert.strictEqual(getPhaseRotationValue(2, 3), '2.RST')
  })

  await it('should return -1 for undefined EVSEs and 0 for empty object', () => {
    assert.strictEqual(getMaxNumberOfEvses(undefined), -1)
    assert.strictEqual(getMaxNumberOfEvses({}), 0)
  })

  await it('should throw for undefined or empty configuration', t => {
    // Arrange
    const errorMock = t.mock.method(logger, 'error')

    // Act & Assert
    assert.throws(
      () => {
        checkConfiguration(undefined, 'log prefix |', 'configuration.json')
      },
      { message: /Failed to read charging station configuration file configuration\.json/ }
    )
    assert.strictEqual(errorMock.mock.calls.length, 1)
    assert.throws(
      () => {
        checkConfiguration({}, 'log prefix |', 'configuration.json')
      },
      { message: /Empty charging station configuration from file configuration\.json/ }
    )
    assert.strictEqual(errorMock.mock.calls.length, 2)
  })

  await it('should warn and clear status when connector has predefined status', t => {
    // Arrange
    const warnMock = t.mock.method(logger, 'warn')
    checkStationInfoConnectorStatus(1, {} as ConnectorStatus, 'log prefix |', 'test-template.json')

    // Act & Assert
    assert.strictEqual(warnMock.mock.calls.length, 0)
    const connectorStatus = {
      status: ConnectorStatusEnum.Available,
    } as ConnectorStatus
    checkStationInfoConnectorStatus(1, connectorStatus, 'log prefix |', 'test-template.json')
    assert.strictEqual(warnMock.mock.calls.length, 1)
    assert.strictEqual(connectorStatus.status, undefined)
  })

  await it('should return Available when no bootStatus is defined', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
    })
    const connectorStatus = {} as ConnectorStatus

    // Act & Assert
    assert.strictEqual(
      getBootConnectorStatus(chargingStation, 1, connectorStatus),
      ConnectorStatusEnum.Available
    )
  })

  await it('should return bootStatus from template when defined', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
    })
    const connectorStatus = {
      bootStatus: ConnectorStatusEnum.Unavailable,
    } as ConnectorStatus

    // Act & Assert
    assert.strictEqual(
      getBootConnectorStatus(chargingStation, 1, connectorStatus),
      ConnectorStatusEnum.Unavailable
    )
  })

  await it('should return Unavailable when charging station is inoperative', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorDefaults: { availability: AvailabilityType.Inoperative },
      connectorsCount: 2,
    })
    const connectorStatus = {
      bootStatus: ConnectorStatusEnum.Available,
    } as ConnectorStatus

    // Act & Assert
    assert.strictEqual(
      getBootConnectorStatus(chargingStation, 1, connectorStatus),
      ConnectorStatusEnum.Unavailable
    )
  })

  await it('should return Unavailable when connector is inoperative', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorDefaults: { availability: AvailabilityType.Inoperative },
      connectorsCount: 2,
    })
    const connectorStatus = {
      availability: AvailabilityType.Inoperative,
      bootStatus: ConnectorStatusEnum.Available,
    } as ConnectorStatus

    // Act & Assert
    assert.strictEqual(
      getBootConnectorStatus(chargingStation, 1, connectorStatus),
      ConnectorStatusEnum.Unavailable
    )
  })

  await it('should restore previous status when transaction is in progress', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
    })
    const connectorStatus = {
      bootStatus: ConnectorStatusEnum.Available,
      status: ConnectorStatusEnum.Charging,
      transactionStarted: true,
    } as ConnectorStatus

    // Act & Assert
    assert.strictEqual(
      getBootConnectorStatus(chargingStation, 1, connectorStatus),
      ConnectorStatusEnum.Charging
    )
  })

  await it('should use bootStatus over previous status when no transaction', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
    })
    const connectorStatus = {
      bootStatus: ConnectorStatusEnum.Available,
      status: ConnectorStatusEnum.Charging,
      transactionStarted: false,
    } as ConnectorStatus

    // Act & Assert
    assert.strictEqual(
      getBootConnectorStatus(chargingStation, 1, connectorStatus),
      ConnectorStatusEnum.Available
    )
  })

  // Tests for reservation helper functions
  await it('should return true when reservation has expired', () => {
    assert.strictEqual(hasReservationExpired(createTestReservation(true)), true)
  })

  await it('should return false when reservation is still valid', () => {
    assert.strictEqual(hasReservationExpired(createTestReservation(false)), false)
  })

  await it('should return false when connector has no reservation', () => {
    const connectorStatus = {} as ConnectorStatus
    assert.strictEqual(hasPendingReservation(connectorStatus), false)
  })

  await it('should return true when connector has valid pending reservation', () => {
    const connectorStatus = { reservation: createTestReservation(false) } as ConnectorStatus
    assert.strictEqual(hasPendingReservation(connectorStatus), true)
  })

  await it('should return false when connector reservation has expired', () => {
    const connectorStatus = { reservation: createTestReservation(true) } as ConnectorStatus
    assert.strictEqual(hasPendingReservation(connectorStatus), false)
  })

  await it('should return false when no reservations exist (connector mode)', () => {
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
    })
    assert.strictEqual(hasPendingReservations(chargingStation), false)
  })

  await it('should return true when pending reservation exists (connector mode)', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
    })
    const connectorStatus = chargingStation.getConnectorStatus(1)
    if (connectorStatus != null) {
      connectorStatus.reservation = createTestReservation(false)
    }

    // Act & Assert
    assert.strictEqual(hasPendingReservations(chargingStation), true)
  })

  await it('should return false when no reservations exist (EVSE mode)', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
      stationInfo: { ocppVersion: OCPPVersion.VERSION_201 },
    })

    // Act & Assert
    assert.strictEqual(hasPendingReservations(chargingStation), false)
  })

  await it('should return true when pending reservation exists (EVSE mode)', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
      stationInfo: { ocppVersion: OCPPVersion.VERSION_201 },
    })
    const firstConnectorId = chargingStation.getConnectorIdByEvseId(1)
    const firstConnector =
      firstConnectorId != null ? chargingStation.getConnectorStatus(firstConnectorId) : undefined
    if (firstConnector != null) {
      firstConnector.reservation = createTestReservation(false)
    }

    // Act & Assert
    assert.strictEqual(hasPendingReservations(chargingStation), true)
  })

  await it('should return false when only expired reservations exist (EVSE mode)', () => {
    // Arrange
    const { station: chargingStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 2,
      stationInfo: { ocppVersion: OCPPVersion.VERSION_201 },
    })
    const firstConnectorId = chargingStation.getConnectorIdByEvseId(1)
    const firstConnector =
      firstConnectorId != null ? chargingStation.getConnectorStatus(firstConnectorId) : undefined
    if (firstConnector != null) {
      firstConnector.reservation = createTestReservation(true)
    }

    // Act & Assert
    assert.strictEqual(hasPendingReservations(chargingStation), false)
  })

  await describe('resetConnectorStatus', async () => {
    afterEach(() => {
      standardCleanup()
    })

    await it('should be a no-op for undefined input', () => {
      assert.doesNotThrow(() => {
        resetConnectorStatus(undefined)
      }, 'undefined input must be a safe no-op')
    })

    await it('should reset all transaction fields', () => {
      const connectorStatus: ConnectorStatus = {
        availability: AvailabilityType.Operative,
        MeterValues: [],
        transactionBeginMeterValue: { sampledValue: [], timestamp: new Date() },
        transactionDeauthorized: true,
        transactionDeauthorizedEnergyWh: 500,
        transactionEnergyActiveImportRegisterValue: 1234,
        transactionEvseSent: true,
        transactionGroupIdToken: 'group-token',
        transactionId: 'tx-123',
        transactionIdTag: 'tag-abc',
        transactionIdTokenSent: true,
        transactionPending: true,
        transactionRemoteStarted: true,
        transactionSeqNo: 5,
        transactionStart: new Date(),
        transactionStarted: true,
        transactionStartedExhaustedTransactionId: 'tx-123',
      }

      resetConnectorStatus(connectorStatus)

      assert.strictEqual(connectorStatus.transactionStarted, false)
      assert.strictEqual(connectorStatus.transactionPending, false)
      assert.strictEqual(connectorStatus.transactionRemoteStarted, false)
      assert.strictEqual(connectorStatus.transactionEnergyActiveImportRegisterValue, 0)
      assert.strictEqual(connectorStatus.transactionId, undefined)
      assert.strictEqual(connectorStatus.transactionIdTag, undefined)
      assert.strictEqual(connectorStatus.transactionGroupIdToken, undefined)
      assert.strictEqual(connectorStatus.transactionStart, undefined)
      assert.strictEqual(connectorStatus.transactionBeginMeterValue, undefined)
      assert.strictEqual(connectorStatus.transactionSeqNo, undefined)
      assert.strictEqual(connectorStatus.transactionStartedExhaustedTransactionId, undefined)
      assert.strictEqual(connectorStatus.transactionEvseSent, undefined)
      assert.strictEqual(connectorStatus.transactionIdTokenSent, undefined)
      assert.strictEqual(connectorStatus.transactionDeauthorized, undefined)
      assert.strictEqual(connectorStatus.transactionDeauthorizedEnergyWh, undefined)
      assert.strictEqual(connectorStatus.idTagAuthorized, false)
      assert.strictEqual(connectorStatus.idTagLocalAuthorized, false)
      assert.strictEqual(connectorStatus.authorizeIdTag, undefined)
      assert.strictEqual(connectorStatus.localAuthorizeIdTag, undefined)
    })

    await it('should remove TX_PROFILE charging profiles matching transaction', () => {
      const txProfile = {
        chargingProfileId: 1,
        chargingProfilePurpose: ChargingProfilePurposeType.TX_PROFILE,
        stackLevel: 0,
        transactionId: 'tx-123',
      } as unknown as ChargingProfile
      const otherProfile = {
        chargingProfileId: 2,
        chargingProfilePurpose: ChargingProfilePurposeType.TX_DEFAULT_PROFILE,
        stackLevel: 0,
      } as unknown as ChargingProfile
      const connectorStatus: ConnectorStatus = {
        availability: AvailabilityType.Operative,
        chargingProfiles: [txProfile, otherProfile],
        MeterValues: [],
        transactionId: 'tx-123',
        transactionStarted: true,
      }

      resetConnectorStatus(connectorStatus)

      if (connectorStatus.chargingProfiles == null) {
        assert.fail('chargingProfiles should not be undefined')
      }
      assert.strictEqual(connectorStatus.chargingProfiles.length, 1)
      assert.strictEqual(
        connectorStatus.chargingProfiles[0].chargingProfilePurpose,
        ChargingProfilePurposeType.TX_DEFAULT_PROFILE
      )
    })

    await it('should preserve non-transaction fields', () => {
      const connectorStatus: ConnectorStatus = {
        availability: AvailabilityType.Operative,
        energyActiveImportIntervalBaselines: { 'station:aligned': 42 },
        MeterValues: [{}],
        status: ConnectorStatusEnum.Available,
        transactionEnergyActiveImportIntervalBaselines: { transaction: 21 },
        transactionStarted: true,
      }

      resetConnectorStatus(connectorStatus)

      assert.strictEqual(connectorStatus.availability, AvailabilityType.Operative)
      assert.deepStrictEqual(connectorStatus.energyActiveImportIntervalBaselines, {
        'station:aligned': 42,
      })
      assert.strictEqual(connectorStatus.status, ConnectorStatusEnum.Available)
      assert.strictEqual(connectorStatus.MeterValues.length, 1)
      assert.strictEqual(connectorStatus.transactionEnergyActiveImportIntervalBaselines, undefined)
    })
  })

  await describe('getMaxConfiguredNumberOfConnectors', async () => {
    await it('should return undefined for undefined input', () => {
      assert.strictEqual(getMaxConfiguredNumberOfConnectors(undefined), undefined)
    })

    await it('should return undefined for empty array', () => {
      assert.strictEqual(getMaxConfiguredNumberOfConnectors([]), undefined)
    })

    await it('should return the number itself for scalar input', () => {
      assert.strictEqual(getMaxConfiguredNumberOfConnectors(3), 3)
    })

    await it('should return the worst-case (max) of a non-empty array', () => {
      assert.strictEqual(getMaxConfiguredNumberOfConnectors([2, 4, 6]), 6)
      assert.strictEqual(getMaxConfiguredNumberOfConnectors([1]), 1)
      assert.strictEqual(getMaxConfiguredNumberOfConnectors([5, 1, 3]), 5)
    })
  })

  await describe('pickConfiguredNumberOfConnectors', async () => {
    await it('should return undefined for undefined input', () => {
      assert.strictEqual(pickConfiguredNumberOfConnectors(undefined), undefined)
    })

    await it('should return undefined for empty array', () => {
      assert.strictEqual(pickConfiguredNumberOfConnectors([]), undefined)
    })

    await it('should return the number itself for scalar input', () => {
      assert.strictEqual(pickConfiguredNumberOfConnectors(3), 3)
    })

    await it('should return one of the array elements for non-empty array', () => {
      const candidates = [2, 4, 6]
      for (let i = 0; i < 50; i++) {
        const picked = pickConfiguredNumberOfConnectors(candidates)
        assert.ok(picked != null && candidates.includes(picked))
      }
    })
  })

  await describe('getSingleChargingSchedule', async () => {
    await it('should return the schedule unchanged for OCPP 1.6 single-schedule shape', () => {
      const schedule = { chargingSchedulePeriod: [], duration: 3600 } as unknown as ChargingSchedule
      const chargingProfile = {
        chargingProfileId: 1,
        chargingSchedule: schedule,
      } as unknown as ChargingProfile

      const result = getSingleChargingSchedule(chargingProfile)

      assert.strictEqual(result, schedule)
    })

    await it('should unwrap a length-1 OCPP 2.0.x chargingSchedule array', () => {
      const schedule = { chargingSchedulePeriod: [], duration: 3600 } as unknown as ChargingSchedule
      const chargingProfile = {
        chargingProfileId: 1,
        chargingSchedule: [schedule],
      } as unknown as ChargingProfile

      const result = getSingleChargingSchedule(chargingProfile)

      assert.strictEqual(result, schedule)
    })

    await it('should return undefined for an OCPP 2.0.x chargingSchedule array with 2 entries', () => {
      const schedule1 = {
        chargingSchedulePeriod: [],
        duration: 3600,
      } as unknown as ChargingSchedule
      const schedule2 = {
        chargingSchedulePeriod: [],
        duration: 7200,
      } as unknown as ChargingSchedule
      const chargingProfile = {
        chargingProfileId: 1,
        chargingSchedule: [schedule1, schedule2],
      } as unknown as ChargingProfile

      const result = getSingleChargingSchedule(chargingProfile)

      assert.strictEqual(result, undefined)
    })

    await it('should return undefined for an empty OCPP 2.0.x chargingSchedule array', () => {
      const chargingProfile = {
        chargingProfileId: 1,
        chargingSchedule: [],
      } as unknown as ChargingProfile

      const result = getSingleChargingSchedule(chargingProfile)

      assert.strictEqual(result, undefined)
    })

    await it('should return undefined for an OCPP 2.0.x chargingSchedule array with 3 entries (spec upper bound)', () => {
      const schedule1 = {
        chargingSchedulePeriod: [],
        duration: 3600,
      } as unknown as ChargingSchedule
      const schedule2 = {
        chargingSchedulePeriod: [],
        duration: 7200,
      } as unknown as ChargingSchedule
      const schedule3 = {
        chargingSchedulePeriod: [],
        duration: 10800,
      } as unknown as ChargingSchedule
      const chargingProfile = {
        chargingProfileId: 1,
        chargingSchedule: [schedule1, schedule2, schedule3],
      } as unknown as ChargingProfile

      const result = getSingleChargingSchedule(chargingProfile)

      assert.strictEqual(result, undefined)
    })
  })

  // Test setup rationale: the mock station's `stationInfo` reassignment
  // after construction only reaches code paths that read
  // `chargingStation.stationInfo` directly (currently the `maximumPower`
  // sanity check and the `currentOutType` switch in the limit builder).
  // Factory methods like `getNumberOfPhases` / `getVoltageOut` capture
  // `stationInfoOverrides` in a closure at construction time and do NOT
  // re-read the mutated `stationInfo`.
  const seedConnectorZeroWithProfiles = (profiles: ChargingProfile[]) => {
    const { station } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
    })
    station.stationInfo = {
      ...(station.stationInfo ?? {}),
      currentOutType: CurrentType.AC,
      maximumPower: 22_000,
    } as unknown as ChargingStationInfo
    const connectorZero = station.getConnectorStatus(0)
    assert.ok(connectorZero != null, 'connector 0 must exist on the mock station')
    connectorZero.chargingProfiles = profiles
    return station
  }

  await describe('getChargingStationChargingProfilesLimit station-scope filter', async () => {
    const buildStationScopeProfile = (
      purpose: ChargingProfilePurposeType,
      limitW: number,
      stackLevel = 0,
      chargingProfileId = 1
    ): ChargingProfile => {
      return {
        chargingProfileId,
        chargingProfilePurpose: purpose,
        chargingSchedule: {
          chargingRateUnit: ChargingRateUnitType.WATT,
          chargingSchedulePeriod: [{ limit: limitW, startPeriod: 0 }],
          duration: 3600,
          startSchedule: new Date(Date.now() - 60_000),
        },
        stackLevel,
      } as unknown as ChargingProfile
    }

    await it('should accept OCPP 1.6 CHARGE_POINT_MAX_PROFILE station-scope profile', () => {
      const station = seedConnectorZeroWithProfiles([
        buildStationScopeProfile(ChargingProfilePurposeType.CHARGE_POINT_MAX_PROFILE, 5000),
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 5000)
    })

    await it('should accept OCPP 2.0.1 ChargingStationMaxProfile station-scope profile', () => {
      const station = seedConnectorZeroWithProfiles([
        buildStationScopeProfile(ChargingProfilePurposeType.ChargingStationMaxProfile, 7000),
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 7000)
    })

    await it('should accept OCPP 2.0.1 ChargingStationExternalConstraints station-scope profile', () => {
      const station = seedConnectorZeroWithProfiles([
        buildStationScopeProfile(
          ChargingProfilePurposeType.ChargingStationExternalConstraints,
          6500
        ),
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 6500)
    })

    await it('should reject TX_PROFILE (connector-scope) at the station-scope filter', () => {
      const station = seedConnectorZeroWithProfiles([
        buildStationScopeProfile(ChargingProfilePurposeType.TX_PROFILE, 4000),
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, undefined)
    })

    await it('should pick the highest stackLevel when multiple station-scope profiles are seeded', () => {
      const station = seedConnectorZeroWithProfiles([
        buildStationScopeProfile(ChargingProfilePurposeType.ChargingStationMaxProfile, 3000, 0, 1),
        buildStationScopeProfile(ChargingProfilePurposeType.ChargingStationMaxProfile, 8000, 5, 2),
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 8000)
    })

    await it('should drop TX_PROFILE and keep station-scope profile when both are seeded', () => {
      const station = seedConnectorZeroWithProfiles([
        buildStationScopeProfile(
          ChargingProfilePurposeType.ChargingStationExternalConstraints,
          6000,
          0,
          1
        ),
        buildStationScopeProfile(ChargingProfilePurposeType.TX_PROFILE, 9000, 5, 2),
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 6000)
    })
  })

  await describe('getChargingStationChargingProfilesLimit schedule preparation', async () => {
    // DST-stable frozen clock for deterministic schedule translation.
    const frozenNow = Date.UTC(2024, 6, 15, 12, 0, 0)

    beforeEach(() => {
      mock.timers.enable({ apis: ['Date'], now: frozenNow })
    })

    await it('should evaluate a daily recurring profile translated to the current interval', () => {
      const station = seedConnectorZeroWithProfiles([
        {
          chargingProfileId: 1,
          chargingProfileKind: ChargingProfileKindType.RECURRING,
          chargingProfilePurpose: ChargingProfilePurposeType.ChargingStationMaxProfile,
          chargingSchedule: {
            chargingRateUnit: ChargingRateUnitType.WATT,
            chargingSchedulePeriod: [{ limit: 5000, startPeriod: 0 }],
            duration: 10_800,
            startSchedule: new Date(Date.now() - 26 * 3600 * 1000),
          },
          recurrencyKind: RecurrencyKindType.DAILY,
          stackLevel: 0,
        } as unknown as ChargingProfile,
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 5000)
    })

    await it('should evaluate a relative profile against the connector transaction start', () => {
      const station = seedConnectorZeroWithProfiles([
        {
          chargingProfileId: 1,
          chargingProfileKind: ChargingProfileKindType.RELATIVE,
          chargingProfilePurpose: ChargingProfilePurposeType.ChargingStationMaxProfile,
          chargingSchedule: {
            chargingRateUnit: ChargingRateUnitType.WATT,
            chargingSchedulePeriod: [{ limit: 5000, startPeriod: 0 }],
            duration: 3600,
            startSchedule: new Date(Date.now() + 3600 * 1000),
          },
          stackLevel: 0,
        } as unknown as ChargingProfile,
      ])
      const connectorZero = station.getConnectorStatus(0)
      assert.ok(connectorZero != null)
      connectorZero.transactionStarted = true
      connectorZero.transactionStart = new Date(Date.now() - 30 * 60 * 1000)

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 5000)
    })

    await it('should attribute the limit to the profile whose duration preparation clamped', () => {
      const station = seedConnectorZeroWithProfiles([
        {
          chargingProfileId: 1,
          chargingProfilePurpose: ChargingProfilePurposeType.ChargingStationMaxProfile,
          chargingSchedule: {
            chargingRateUnit: ChargingRateUnitType.AMPERE,
            chargingSchedulePeriod: [],
            duration: 3600,
            startSchedule: new Date(Date.now() - 60_000),
          },
          stackLevel: 1,
        } as unknown as ChargingProfile,
        {
          chargingProfileId: 2,
          chargingProfileKind: ChargingProfileKindType.RECURRING,
          chargingProfilePurpose: ChargingProfilePurposeType.ChargingStationMaxProfile,
          chargingSchedule: {
            chargingRateUnit: ChargingRateUnitType.WATT,
            chargingSchedulePeriod: [
              { limit: 5000, startPeriod: 0 },
              { limit: 7000, startPeriod: 90_000 },
            ],
            duration: 172_800,
            startSchedule: new Date(Date.now() - 30 * 60 * 1000),
          },
          recurrencyKind: RecurrencyKindType.DAILY,
          stackLevel: 0,
        } as unknown as ChargingProfile,
      ])

      const limit = getChargingStationChargingProfilesLimit(station)

      assert.strictEqual(limit, 5000)
    })
  })
})
