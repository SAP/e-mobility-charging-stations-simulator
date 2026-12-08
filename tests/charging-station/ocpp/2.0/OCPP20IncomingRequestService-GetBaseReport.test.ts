/**
 * @file Tests for OCPP20IncomingRequestService GetBaseReport
 * @description Unit tests for OCPP 2.0 GetBaseReport command handling (B07)
 */
import { millisecondsToSeconds } from 'date-fns'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import type { ChargingStation } from '../../../../src/charging-station/index.js'
import type { RequestParams } from '../../../../src/types/index.js'

import {
  addConfigurationKey,
  buildConfigKey,
  deleteConfigurationKey,
  setConfigurationKeyValue,
} from '../../../../src/charging-station/index.js'
import { createTestableIncomingRequestService } from '../../../../src/charging-station/ocpp/2.0/__testable__/index.js'
import { OCPP20IncomingRequestService } from '../../../../src/charging-station/ocpp/2.0/OCPP20IncomingRequestService.js'
import { OCPP20VariableManager } from '../../../../src/charging-station/ocpp/2.0/OCPP20VariableManager.js'
import {
  AttributeEnumType,
  GenericDeviceModelStatusEnumType,
  OCPP20ComponentName,
  OCPP20DeviceInfoVariableName,
  type OCPP20GetBaseReportRequest,
  type OCPP20GetBaseReportResponse,
  OCPP20IncomingRequestCommand,
  OCPP20OptionalVariableName,
  OCPP20RequiredVariableName,
  type OCPP20SetVariableResultType,
  OCPPVersion,
  ReportBaseEnumType,
  type ReportDataType,
  SetVariableStatusEnumType,
  StandardParametersKey,
} from '../../../../src/types/index.js'
import { Constants, logger } from '../../../../src/utils/index.js'
import { flushMicrotasks, standardCleanup } from '../../../helpers/TestLifecycleHelpers.js'
import {
  TEST_CHARGE_POINT_MODEL,
  TEST_CHARGE_POINT_SERIAL_NUMBER,
  TEST_CHARGE_POINT_VENDOR,
  TEST_CHARGING_STATION_BASE_NAME,
  TEST_FIRMWARE_VERSION,
} from '../../ChargingStationTestConstants.js'
import { createMockChargingStation } from '../../helpers/StationHelpers.js'
import { createOCPP20RequestTestContext } from './OCPP20TestUtils.js'

await describe('B07 - Get Base Report', async () => {
  let station: ChargingStation
  let incomingRequestService: OCPP20IncomingRequestService
  let testableService: ReturnType<typeof createTestableIncomingRequestService>

  beforeEach(() => {
    const { station: mockStation } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 3,
      evseConfiguration: { evsesCount: 3 },
      ocppConfiguration: {
        configurationKey: [
          {
            key: StandardParametersKey.HeartbeatInterval,
            readonly: false,
            value: millisecondsToSeconds(Constants.DEFAULT_HEARTBEAT_INTERVAL_MS).toString(),
          },
          {
            key: StandardParametersKey.MeterValueSampleInterval,
            readonly: false,
            value: millisecondsToSeconds(Constants.DEFAULT_METER_VALUES_INTERVAL_MS).toString(),
          },
        ],
      },
      stationInfo: {
        chargePointModel: TEST_CHARGE_POINT_MODEL,
        chargePointSerialNumber: TEST_CHARGE_POINT_SERIAL_NUMBER,
        chargePointVendor: TEST_CHARGE_POINT_VENDOR,
        firmwareVersion: TEST_FIRMWARE_VERSION,
        ocppStrictCompliance: false,
        ocppVersion: OCPPVersion.VERSION_201,
      },
      websocketPingInterval: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS,
    })
    station = mockStation

    incomingRequestService = new OCPP20IncomingRequestService()

    testableService = createTestableIncomingRequestService(incomingRequestService)
  })

  // Reset singleton state after each test to ensure test isolation
  afterEach(() => {
    standardCleanup()
    OCPP20VariableManager.getInstance().resetRuntimeOverrides()
  })

  // FR: B07.FR.01, B07.FR.07
  await it('should handle GetBaseReport request with ConfigurationInventory', () => {
    const request: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 1,
    }

    const response = testableService.handleRequestGetBaseReport(station, request)

    assert.notStrictEqual(response, undefined)
    assert.strictEqual(response.status, GenericDeviceModelStatusEnumType.Accepted)
  })

  // FR: B08.FR.02
  await it('should handle GetBaseReport request with FullInventory', () => {
    const request: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.FullInventory,
      requestId: 2,
    }

    const response = testableService.handleRequestGetBaseReport(station, request)

    assert.notStrictEqual(response, undefined)
    assert.strictEqual(response.status, GenericDeviceModelStatusEnumType.Accepted)
  })

  await it('should include registry variables with Actual attribute only for unsupported types', () => {
    const reportData = testableService.buildReportData(station, ReportBaseEnumType.FullInventory)
    const heartbeatEntry = reportData.find(
      (item: ReportDataType) =>
        item.variable.name === (OCPP20OptionalVariableName.HeartbeatInterval as string) &&
        item.component.name === (OCPP20ComponentName.OCPPCommCtrlr as string)
    )
    assert.notStrictEqual(heartbeatEntry, undefined)
    if (heartbeatEntry) {
      const types = heartbeatEntry.variableAttribute.map(
        (a: { type?: string; value?: string }) => a.type
      )
      assert.deepStrictEqual(types, [AttributeEnumType.Actual])
    }
    // Boolean variable (AuthorizeRemoteStart) should only include Actual
    const authorizeRemoteStartEntry = reportData.find(
      (item: ReportDataType) =>
        item.variable.name === (OCPP20RequiredVariableName.AuthorizeRemoteStart as string) &&
        item.component.name === (OCPP20ComponentName.AuthCtrlr as string)
    )
    assert.notStrictEqual(authorizeRemoteStartEntry, undefined)
    if (authorizeRemoteStartEntry) {
      const types = authorizeRemoteStartEntry.variableAttribute.map(
        (a: { type?: string; value?: string }) => a.type
      )
      assert.deepStrictEqual(types, [AttributeEnumType.Actual])
    }
  })

  await it('should report station and physical EVSE scopes for SendDuringIdle', () => {
    const manager = OCPP20VariableManager.getInstance()
    const [setResult] = manager.setVariables(station, [
      {
        attributeValue: 'true',
        component: { evse: { id: 2 }, name: OCPP20ComponentName.AlignedDataCtrlr },
        variable: { name: OCPP20OptionalVariableName.SendDuringIdle },
      },
    ])
    assert.strictEqual(setResult.attributeStatus, SetVariableStatusEnumType.Accepted)

    const reportData = testableService.buildReportData(station, ReportBaseEnumType.FullInventory)
    const entries = reportData.filter(
      (item: ReportDataType) =>
        item.component.name === (OCPP20ComponentName.AlignedDataCtrlr as string) &&
        item.variable.name === (OCPP20OptionalVariableName.SendDuringIdle as string)
    )

    assert.deepStrictEqual(
      entries.map(entry => [entry.component.evse?.id, entry.variableAttribute[0]?.value]),
      [
        [undefined, 'false'],
        [1, 'false'],
        [2, 'true'],
        [3, 'false'],
      ]
    )
    assert.strictEqual(
      reportData.some(
        entry =>
          entry.component.name === (OCPP20ComponentName.OCPPCommCtrlr as string) &&
          entry.variable.name.endsWith('.EVSE.2')
      ),
      false
    )
    const configurationReport = testableService.buildReportData(
      station,
      ReportBaseEnumType.ConfigurationInventory
    )
    const scopedEntry = configurationReport.find(
      entry =>
        entry.component.name === (OCPP20ComponentName.AlignedDataCtrlr as string) &&
        entry.component.evse?.id === 2 &&
        entry.variable.name === (OCPP20OptionalVariableName.SendDuringIdle as string)
    )
    assert.strictEqual(scopedEntry?.variableAttribute[0]?.value, 'true')
    assert.strictEqual(
      configurationReport.some(
        entry =>
          entry.component.name === (OCPP20ComponentName.OCPPCommCtrlr as string) &&
          entry.variable.name.endsWith('.EVSE.2')
      ),
      false
    )
  })

  // FR: B08.FR.03
  await it('should handle GetBaseReport request with SummaryInventory', () => {
    const request: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.SummaryInventory,
      requestId: 3,
    }

    const response = testableService.handleRequestGetBaseReport(station, request)

    assert.notStrictEqual(response, undefined)
    assert.strictEqual(response.status, GenericDeviceModelStatusEnumType.Accepted)
  })

  // FR: B08.FR.04
  await it('should return NotSupported for unsupported reportBase', () => {
    const request: OCPP20GetBaseReportRequest = {
      reportBase: 'UnsupportedReportBase' as unknown as ReportBaseEnumType,
      requestId: 4,
    }

    const response = testableService.handleRequestGetBaseReport(station, request)

    assert.notStrictEqual(response, undefined)
    assert.strictEqual(response.status, GenericDeviceModelStatusEnumType.NotSupported)
  })

  // FR: B08.FR.05
  await it('should return Accepted for ConfigurationInventory with configured station', () => {
    // Create a charging station with minimal configuration

    const request: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 5,
    }

    const response = testableService.handleRequestGetBaseReport(station, request)

    assert.notStrictEqual(response, undefined)
    assert.strictEqual(response.status, GenericDeviceModelStatusEnumType.Accepted)
  })

  // FR: B08.FR.06
  await it('should build correct report data for ConfigurationInventory', () => {
    const request: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 6,
    }

    // Test the buildReportData method indirectly by calling handleRequestGetBaseReport
    // and checking if it returns Accepted status (which means data was built successfully)
    const response = testableService.handleRequestGetBaseReport(station, request)

    assert.notStrictEqual(response, undefined)
    assert.strictEqual(response.status, GenericDeviceModelStatusEnumType.Accepted)

    // We can also test the buildReportData method directly if needed
    const reportData = testableService.buildReportData(
      station,
      ReportBaseEnumType.ConfigurationInventory
    )

    assert.ok(Array.isArray(reportData))
    assert.ok(reportData.length > 0, 'report data should not be empty')

    // Check that each report data item has the expected structure
    for (const item of reportData) {
      assert.notStrictEqual(item.component, undefined)
      assert.notStrictEqual(item.component.name, undefined)
      assert.notStrictEqual(item.variable, undefined)
      assert.notStrictEqual(item.variable.name, undefined)
      assert.notStrictEqual(item.variableAttribute, undefined)
      assert.ok(Array.isArray(item.variableAttribute))
      assert.notStrictEqual(item.variableCharacteristics, undefined)
    }
  })

  // FR: B08.FR.07
  await it('should build correct report data for FullInventory with station info', () => {
    const reportData = testableService.buildReportData(station, ReportBaseEnumType.FullInventory)

    assert.ok(Array.isArray(reportData))
    assert.ok(reportData.length > 0, 'report data should not be empty')

    // Check for station info variables
    const modelVariable = reportData.find(
      (item: ReportDataType) =>
        item.variable.name === (OCPP20DeviceInfoVariableName.Model as string) &&
        item.component.name === (OCPP20ComponentName.ChargingStation as string)
    )
    assert.notStrictEqual(modelVariable, undefined)
    if (modelVariable) {
      assert.strictEqual(modelVariable.variableAttribute[0]?.value, TEST_CHARGE_POINT_MODEL)
    }

    const vendorVariable = reportData.find(
      (item: ReportDataType) =>
        item.variable.name === (OCPP20DeviceInfoVariableName.VendorName as string) &&
        item.component.name === (OCPP20ComponentName.ChargingStation as string)
    )
    assert.notStrictEqual(vendorVariable, undefined)
    if (vendorVariable) {
      assert.strictEqual(vendorVariable.variableAttribute[0]?.value, TEST_CHARGE_POINT_VENDOR)
    }
  })

  // FR: B08.FR.08
  await it('should build correct report data for SummaryInventory', () => {
    const reportData = testableService.buildReportData(station, ReportBaseEnumType.SummaryInventory)

    assert.ok(Array.isArray(reportData))
    assert.ok(reportData.length > 0, 'report data should not be empty')

    // Check for availability state variable
    const availabilityVariable = reportData.find(
      (item: ReportDataType) =>
        item.variable.name === (OCPP20DeviceInfoVariableName.AvailabilityState as string) &&
        item.component.name === (OCPP20ComponentName.ChargingStation as string)
    )
    assert.notStrictEqual(availabilityVariable, undefined)
    if (availabilityVariable) {
      assert.strictEqual(availabilityVariable.variableCharacteristics?.supportsMonitoring, true)
    }
  })

  // ReportingValueSize truncation test
  await it('should truncate long SequenceList/MemberList values per ReportingValueSize', () => {
    // Ensure ReportingValueSize is at a small value (default is OCPP20Constants.MAX_REPORTING_VALUE_SIZE). We will override configuration key if absent.
    const reportingSizeKey = buildConfigKey(
      OCPP20ComponentName.DeviceDataCtrlr,
      StandardParametersKey.ReportingValueSize
    )
    // Add or lower configuration key to 10 to force truncation
    addConfigurationKey(station, reportingSizeKey, '10', undefined, {
      overwrite: true,
    })
    setConfigurationKeyValue(station, reportingSizeKey, '10')

    // Choose TimeSource (SequenceList) and construct an artificially long ordered list value > 10 chars
    const variableManager = OCPP20VariableManager.getInstance()
    // Use members exceeding 10 chars total; exclude removed RTC/Manual.
    const longValue = 'Heartbeat,NTP,GPS,RealTimeClock,MobileNetwork,RadioTimeTransmitter'
    // Set Actual (SequenceList). Should accept full value internally.
    const setResult: OCPP20SetVariableResultType[] = variableManager.setVariables(station, [
      {
        attributeType: AttributeEnumType.Actual,
        attributeValue: longValue,
        component: { name: OCPP20ComponentName.ClockCtrlr },
        variable: { name: OCPP20RequiredVariableName.TimeSource },
      },
    ])
    assert.strictEqual(setResult[0].attributeStatus, SetVariableStatusEnumType.Accepted)

    // Build report; value should be truncated to length 10
    const reportData = testableService.buildReportData(station, ReportBaseEnumType.FullInventory)
    const timeSourceEntry = reportData.find(
      (item: ReportDataType) =>
        item.variable.name === (OCPP20RequiredVariableName.TimeSource as string) &&
        item.component.name === (OCPP20ComponentName.ClockCtrlr as string)
    )
    assert.notStrictEqual(timeSourceEntry, undefined)
    if (timeSourceEntry) {
      const reportedAttr = timeSourceEntry.variableAttribute.find(
        (a: { type?: string; value?: string }) => a.type === AttributeEnumType.Actual
      )
      assert.notStrictEqual(reportedAttr, undefined)
      if (reportedAttr && typeof reportedAttr.value === 'string') {
        assert.strictEqual(reportedAttr.value.length, 10)
        assert.ok(longValue.startsWith(reportedAttr.value))
      }
    }
  })

  // FR: B08.FR.09
  await it('should handle GetBaseReport with EVSE structure', () => {
    // Create a station with EVSEs
    const { station: stationWithEvses } = createMockChargingStation({
      baseName: TEST_CHARGING_STATION_BASE_NAME,
      connectorsCount: 3,
      evseConfiguration: { evsesCount: 3 },
      stationInfo: {
        chargePointModel: 'EVSE Test Model',
        chargePointVendor: 'EVSE Test Vendor',
        ocppStrictCompliance: false,
        ocppVersion: OCPPVersion.VERSION_201,
      },
    })

    const reportData = testableService.buildReportData(
      stationWithEvses,
      ReportBaseEnumType.FullInventory
    )

    assert.ok(Array.isArray(reportData))
    assert.ok(reportData.length > 0, 'report data should not be empty')

    // Check if EVSE components are included when EVSEs exist
    const evseComponents = reportData.filter(
      (item: ReportDataType) => item.component.name === (OCPP20ComponentName.EVSE as string)
    )
    if (stationWithEvses.hasEvses) {
      assert.ok(evseComponents.length > 0, 'should include EVSE components')
    }
  })

  // FR: B08.FR.10
  await it('should validate unsupported reportBase correctly', () => {
    const reportData = testableService.buildReportData(
      station,
      'InvalidReportBase' as unknown as ReportBaseEnumType
    )

    assert.ok(Array.isArray(reportData))
    assert.strictEqual(reportData.length, 0)
  })

  await it('should remove only a GetBaseReport cache rejected before response send', async () => {
    const { requestService } = createOCPP20RequestTestContext()
    const responseStation = station
    responseStation.ocppRequestService = requestService
    responseStation.recordRequestStatistic = () => undefined
    const responseService = new OCPP20IncomingRequestService()
    const responseTestable = createTestableIncomingRequestService(responseService)
    const retainedRequest: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 1001,
    }
    assert.strictEqual(
      responseTestable.handleRequestGetBaseReport(responseStation, retainedRequest).status,
      GenericDeviceModelStatusEnumType.Accepted
    )
    const oversizedRequest: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 1002,
    }
    const oversizedReport = responseTestable.buildReportData(
      responseStation,
      ReportBaseEnumType.ConfigurationInventory
    )
    oversizedReport[0].variableAttribute[0].value = 'x'.repeat(1024 * 1024)
    mock.method(
      responseService as unknown as {
        buildReportData: (
          chargingStation: ChargingStation,
          reportBase: ReportBaseEnumType
        ) => ReportDataType[]
      },
      'buildReportData',
      () => oversizedReport
    )

    await assert.rejects(
      responseService.incomingRequestHandler(
        responseStation,
        'oversized-get-base-report-response',
        OCPP20IncomingRequestCommand.GET_BASE_REPORT,
        oversizedRequest
      ),
      /callback capacity exceeded/
    )

    const stationState = (
      responseService as unknown as {
        stationsState: WeakMap<ChargingStation, { reportDataCache: Map<number, ReportDataType[]> }>
      }
    ).stationsState.get(responseStation)
    assert.ok(stationState != null)
    assert.strictEqual(stationState.reportDataCache.has(retainedRequest.requestId), true)
    assert.strictEqual(stationState.reportDataCache.has(oversizedRequest.requestId), false)
  })

  await it('should hold report bytes until NotifyReport settles and then restore capacity', async () => {
    const { requestService } = createOCPP20RequestTestContext()
    station.ocppRequestService = requestService
    station.recordRequestStatistic = () => undefined
    const responseService = new OCPP20IncomingRequestService()
    const responseTestable = createTestableIncomingRequestService(responseService)
    const reportData = responseTestable.buildReportData(
      station,
      ReportBaseEnumType.ConfigurationInventory
    )
    reportData[0].variableAttribute[0].value = 'x'.repeat(600 * 1024)
    mock.method(
      responseService as unknown as {
        buildReportData: (
          chargingStation: ChargingStation,
          reportBase: ReportBaseEnumType
        ) => ReportDataType[]
      },
      'buildReportData',
      () => reportData
    )
    const sentResponses: OCPP20GetBaseReportResponse[] = []
    mock.method(requestService, 'sendResponse', (...args: unknown[]) => {
      sentResponses.push(args[2] as OCPP20GetBaseReportResponse)
      const requestParams = args[4] as RequestParams
      requestParams.onMessageSent?.()
      return Promise.resolve()
    })
    const firstNotifyStarted = Promise.withResolvers<undefined>()
    const releaseFirstNotify = Promise.withResolvers<Record<string, never>>()
    let notifyCalls = 0
    mock.method(requestService, 'requestHandler', (): Promise<Record<string, never>> => {
      ++notifyCalls
      if (notifyCalls === 1) {
        firstNotifyStarted.resolve(undefined)
        return releaseFirstNotify.promise
      }
      return Promise.resolve({})
    })
    const firstRequest: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 1101,
    }
    const duplicateRequest: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: firstRequest.requestId,
    }
    const blockedRequest: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 1102,
    }
    const retryRequest: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: firstRequest.requestId,
    }

    await responseService.incomingRequestHandler(
      station,
      'first-large-report',
      OCPP20IncomingRequestCommand.GET_BASE_REPORT,
      firstRequest
    )
    await firstNotifyStarted.promise
    await assert.rejects(
      responseService.incomingRequestHandler(
        station,
        'duplicate-active-report',
        OCPP20IncomingRequestCommand.GET_BASE_REPORT,
        duplicateRequest
      ),
      /GetBaseReport requestId 1101 is already active/
    )
    assert.strictEqual(sentResponses.length, 1)
    assert.strictEqual(notifyCalls, 1)
    await assert.rejects(
      responseService.incomingRequestHandler(
        station,
        'blocked-large-report',
        OCPP20IncomingRequestCommand.GET_BASE_REPORT,
        blockedRequest
      ),
      /Report callback capacity exceeded/
    )

    releaseFirstNotify.resolve({})
    await flushMicrotasks()
    await flushMicrotasks()
    await responseService.incomingRequestHandler(
      station,
      'retried-large-report',
      OCPP20IncomingRequestCommand.GET_BASE_REPORT,
      retryRequest
    )
    await flushMicrotasks()

    assert.strictEqual(notifyCalls, 2)
    assert.strictEqual(sentResponses[1]?.status, GenericDeviceModelStatusEnumType.Accepted)
    const stationState = (
      responseService as unknown as {
        stationsState: WeakMap<ChargingStation, { reportDataCache: Map<number, ReportDataType[]> }>
      }
    ).stationsState.get(station)
    assert.ok(stationState != null)
    assert.strictEqual(stationState.reportDataCache.size, 0)
  })

  await it('should retain GetBaseReport data until NotifyReport completes', async () => {
    const notifyReportStarted = Promise.withResolvers<undefined>()
    const notifyReportCompletion = Promise.withResolvers<Record<string, never>>()
    station.recordRequestStatistic = () => undefined
    mock.method(
      station.ocppRequestService,
      'sendResponse',
      (...args: unknown[]): Promise<Record<string, never>> => {
        const requestParams = args[4] as RequestParams
        requestParams.onMessageSent?.()
        return Promise.resolve({})
      }
    )
    mock.method(station.ocppRequestService, 'requestHandler', () => {
      notifyReportStarted.resolve(undefined)
      return notifyReportCompletion.promise
    })
    const request: OCPP20GetBaseReportRequest = {
      reportBase: ReportBaseEnumType.ConfigurationInventory,
      requestId: 1003,
    }

    await incomingRequestService.incomingRequestHandler(
      station,
      'successful-get-base-report-response',
      OCPP20IncomingRequestCommand.GET_BASE_REPORT,
      request
    )
    await notifyReportStarted.promise

    const stationState = (
      incomingRequestService as unknown as {
        stationsState: WeakMap<ChargingStation, { reportDataCache: Map<number, ReportDataType[]> }>
      }
    ).stationsState.get(station)
    assert.ok(stationState != null)
    assert.strictEqual(stationState.reportDataCache.has(request.requestId), true)

    notifyReportCompletion.resolve({})
    await flushMicrotasks()
    assert.strictEqual(stationState.reportDataCache.has(request.requestId), false)
  })

  await describe('NotifyReport chunking per DeviceDataCtrlr.ItemsPerMessage', async () => {
    const itemsPerMessageKey = buildConfigKey(
      OCPP20ComponentName.DeviceDataCtrlr,
      OCPP20RequiredVariableName.ItemsPerMessage,
      'GetReport'
    )

    const buildSyntheticReportData = (count: number): ReportDataType[] =>
      Array.from({ length: count }, (_, index) => ({
        component: { name: OCPP20ComponentName.DeviceDataCtrlr },
        variable: { name: `TestVariable${index.toString()}` },
        variableAttribute: [{ type: AttributeEnumType.Actual, value: index.toString() }],
      }))

    const setItemsPerMessage = (value: string): void => {
      addConfigurationKey(station, itemsPerMessageKey, value, undefined, { overwrite: true })
      setConfigurationKeyValue(station, itemsPerMessageKey, value)
    }

    const runGetBaseReport = async (
      reportItemsCount: number,
      requestId: number
    ): Promise<{ reportData?: ReportDataType[]; seqNo: number; tbc?: boolean }[]> => {
      station.recordRequestStatistic = () => undefined
      mock.method(
        incomingRequestService as unknown as {
          buildReportData: (
            chargingStation: ChargingStation,
            reportBase: ReportBaseEnumType
          ) => ReportDataType[]
        },
        'buildReportData',
        () => buildSyntheticReportData(reportItemsCount)
      )
      mock.method(
        station.ocppRequestService,
        'sendResponse',
        (...args: unknown[]): Promise<Record<string, never>> => {
          const requestParams = args[4] as RequestParams
          requestParams.onMessageSent?.()
          return Promise.resolve({})
        }
      )
      const notifyReportsDone = Promise.withResolvers<undefined>()
      const notifyReports: { reportData?: ReportDataType[]; seqNo: number; tbc?: boolean }[] = []
      mock.method(station.ocppRequestService, 'requestHandler', (...args: unknown[]) => {
        const payload = args[2] as { reportData?: ReportDataType[]; seqNo: number; tbc?: boolean }
        notifyReports.push(payload)
        if (payload.tbc !== true) {
          notifyReportsDone.resolve(undefined)
        }
        return Promise.resolve({})
      })

      await incomingRequestService.incomingRequestHandler(
        station,
        `get-base-report-chunking-${requestId.toString()}`,
        OCPP20IncomingRequestCommand.GET_BASE_REPORT,
        { reportBase: ReportBaseEnumType.FullInventory, requestId }
      )
      await notifyReportsDone.promise
      return notifyReports
    }

    // FR: B07.FR.04 (OCPP 2.0.1 §2.1.16)
    await it('should split NotifyReport using configured ItemsPerMessage', async () => {
      setItemsPerMessage('2')

      const notifyReports = await runGetBaseReport(5, 2001)

      assert.strictEqual(notifyReports.length, 3)
      assert.deepStrictEqual(
        notifyReports.map(({ reportData, seqNo, tbc }) => ({
          items: reportData?.length,
          seqNo,
          tbc,
        })),
        [
          { items: 2, seqNo: 0, tbc: true },
          { items: 2, seqNo: 1, tbc: true },
          { items: 1, seqNo: 2, tbc: false },
        ]
      )
    })

    await it('should fall back to 100 items per message when ItemsPerMessage is missing', async () => {
      deleteConfigurationKey(station, itemsPerMessageKey)

      const notifyReports = await runGetBaseReport(150, 2002)

      assert.deepStrictEqual(
        notifyReports.map(({ reportData, seqNo, tbc }) => ({
          items: reportData?.length,
          seqNo,
          tbc,
        })),
        [
          { items: 100, seqNo: 0, tbc: true },
          { items: 50, seqNo: 1, tbc: false },
        ]
      )
    })

    for (const invalidValue of ['abc', '0', '-5']) {
      await it(`should fall back to 100 items per message when ItemsPerMessage is '${invalidValue}'`, async () => {
        setItemsPerMessage(invalidValue)

        const notifyReports = await runGetBaseReport(150, 2003)

        assert.deepStrictEqual(
          notifyReports.map(({ reportData }) => reportData?.length),
          [100, 50]
        )
      })
    }
  })

  await describe('GET_BASE_REPORT event listener', async () => {
    let listenerService: OCPP20IncomingRequestService
    let sendNotifyMock: ReturnType<typeof mock.fn>

    beforeEach(() => {
      listenerService = new OCPP20IncomingRequestService()
      sendNotifyMock = mock.method(
        listenerService as unknown as {
          sendNotifyReportRequest: (
            chargingStation: ChargingStation,
            request: OCPP20GetBaseReportRequest,
            response: OCPP20GetBaseReportResponse
          ) => Promise<void>
        },
        'sendNotifyReportRequest',
        async () => Promise.resolve()
      )
    })

    afterEach(() => {
      standardCleanup()
    })

    await it('should register GET_BASE_REPORT event listener in constructor', () => {
      assert.strictEqual(
        listenerService.listenerCount(OCPP20IncomingRequestCommand.GET_BASE_REPORT),
        1
      )
    })

    await it('should call sendNotifyReportRequest when response is Accepted', () => {
      const request: OCPP20GetBaseReportRequest = {
        reportBase: ReportBaseEnumType.FullInventory,
        requestId: 1,
      }
      const response: OCPP20GetBaseReportResponse = {
        status: GenericDeviceModelStatusEnumType.Accepted,
      }

      listenerService.emit(OCPP20IncomingRequestCommand.GET_BASE_REPORT, station, request, response)

      assert.strictEqual(sendNotifyMock.mock.callCount(), 1)
    })

    await it('should NOT call sendNotifyReportRequest when response is NotSupported', () => {
      const request: OCPP20GetBaseReportRequest = {
        reportBase: ReportBaseEnumType.FullInventory,
        requestId: 2,
      }
      const response: OCPP20GetBaseReportResponse = {
        status: GenericDeviceModelStatusEnumType.NotSupported,
      }

      listenerService.emit(OCPP20IncomingRequestCommand.GET_BASE_REPORT, station, request, response)

      assert.strictEqual(sendNotifyMock.mock.callCount(), 0)
    })

    await it('should handle sendNotifyReportRequest rejection gracefully', async () => {
      const mockSendNotify = mock.method(
        listenerService as unknown as {
          sendNotifyReportRequest: (
            chargingStation: ChargingStation,
            request: OCPP20GetBaseReportRequest,
            response: OCPP20GetBaseReportResponse
          ) => Promise<void>
        },
        'sendNotifyReportRequest',
        async () => Promise.reject(new Error('notify report error'))
      )
      const errorMock = mock.method(logger, 'error')

      const request: OCPP20GetBaseReportRequest = {
        reportBase: ReportBaseEnumType.FullInventory,
        requestId: 3,
      }
      const response: OCPP20GetBaseReportResponse = {
        status: GenericDeviceModelStatusEnumType.Accepted,
      }

      listenerService.emit(OCPP20IncomingRequestCommand.GET_BASE_REPORT, station, request, response)

      await flushMicrotasks()

      // Assert: the listener invoked the (failing) notification and swallowed the rejection
      assert.strictEqual(mockSendNotify.mock.callCount(), 1)
      // Assert: the error was logged via the .catch handler
      assert.strictEqual(errorMock.mock.callCount(), 1)
    })
  })
})
