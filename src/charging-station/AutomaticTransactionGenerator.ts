// Partial Copyright Jerome Benoit. 2021-2025. All Rights Reserved.

import { hoursToMilliseconds, secondsToMilliseconds } from 'date-fns'
import { randomInt } from 'node:crypto'

import type { ChargingStation } from './ChargingStation.js'

import { BaseError } from '../exception/index.js'
import { PerformanceStatistics } from '../performance/index.js'
import {
  ChargingStationEvents,
  IdTagDistribution,
  type StartTransactionResult,
  type Status,
  StopTransactionReason,
  type StopTransactionResult,
} from '../types/index.js'
import {
  clone,
  Constants,
  convertToDate,
  formatDurationMilliSeconds,
  interruptibleSleep,
  isEmpty,
  isValidDate,
  isValidRandomIntBounds,
  logger,
  logPrefix,
  secureRandom,
} from '../utils/index.js'
import { checkChargingStationState } from './Helpers.js'
import { IdTagsCache } from './IdTagsCache.js'
import {
  isIdTagAuthorized,
  startTransactionOnConnector,
  stopTransactionOnConnector,
} from './ocpp/index.js'

const moduleName = 'AutomaticTransactionGenerator'

export class AutomaticTransactionGenerator {
  private static readonly instances: Map<string, AutomaticTransactionGenerator> = new Map<
    string,
    AutomaticTransactionGenerator
  >()

  public readonly connectorsStatus: Map<number, Status> = new Map<number, Status>()
  public started = false

  private readonly chargingStation: ChargingStation
  private configurationValidationResult: boolean | undefined
  private readonly connectorAbortControllers: Map<number, AbortController> = new Map<
    number,
    AbortController
  >()

  private starting = false
  private stopping = false

  private constructor (chargingStation: ChargingStation) {
    this.chargingStation = chargingStation
    this.initializeConnectorsStatus()
    // Event-driven cache invalidation via ChargingStationEvents.updated —
    // ATG must track any in-flight config change (e.g. the templateFileWatcher
    // reload path in ChargingStation.start()) between successive
    // validateConfiguration retries (issue #1965). The clear is O(1); the
    // next call re-parses four numeric bounds. stop() still clears the
    // cache as a safety net.
    this.chargingStation.on(ChargingStationEvents.updated, this.onUpdated)
  }

  public static deleteInstance (chargingStation: ChargingStation): boolean {
    const hashId = chargingStation.stationInfo?.hashId
    if (hashId == null) {
      return false
    }
    const instance = AutomaticTransactionGenerator.instances.get(hashId)
    if (instance != null) {
      // Symmetric cleanup: constructor subscribed, deleteInstance unsubscribes
      // so the retired instance is not retained by the charging station's
      // listener array across a getInstance/deleteInstance churn cycle.
      instance.chargingStation.off(ChargingStationEvents.updated, instance.onUpdated)
    }
    return AutomaticTransactionGenerator.instances.delete(hashId)
  }

  public static getInstance (
    chargingStation: ChargingStation
  ): AutomaticTransactionGenerator | undefined {
    const hashId = chargingStation.stationInfo?.hashId
    if (hashId == null) {
      return undefined
    }
    if (!AutomaticTransactionGenerator.instances.has(hashId)) {
      AutomaticTransactionGenerator.instances.set(
        hashId,
        new AutomaticTransactionGenerator(chargingStation)
      )
    }
    return AutomaticTransactionGenerator.instances.get(hashId)
  }

  public start (stopAbsoluteDuration?: boolean): void {
    if (!checkChargingStationState(this.chargingStation, this.logPrefix())) {
      return
    }
    if (this.started) {
      logger.warn(`${this.logPrefix()} ${moduleName}.start: Already started`)
      return
    }
    if (this.starting) {
      logger.warn(`${this.logPrefix()} ${moduleName}.start: Already starting`)
      return
    }
    this.starting = true
    this.startConnectors(stopAbsoluteDuration)
    this.started = true
    this.starting = false
  }

  public startConnector (connectorId: number, stopAbsoluteDuration?: boolean): void {
    if (!checkChargingStationState(this.chargingStation, this.logPrefix(connectorId))) {
      return
    }
    if (!this.connectorsStatus.has(connectorId)) {
      logger.error(
        `${this.logPrefix(connectorId)} ${moduleName}.startConnector: Starting on non-existent connector`
      )
      throw new BaseError(`Connector ${connectorId.toString()} does not exist`)
    }
    if (this.connectorsStatus.get(connectorId)?.start === false) {
      if (!this.validateConfiguration()) {
        return
      }
      this.internalStartConnector(connectorId, stopAbsoluteDuration).catch((error: unknown) =>
        logger.error(
          `${this.logPrefix(connectorId)} ${moduleName}.startConnector: Error while starting connector:`,
          error
        )
      )
    } else if (this.connectorsStatus.get(connectorId)?.start === true) {
      logger.warn(
        `${this.logPrefix(connectorId)} ${moduleName}.startConnector: Already started on connector`
      )
    }
  }

  public stop (): void {
    // Reset before the guards so external startConnector() callers can
    // recover from a cached-false state via stop() even when start()
    // was never called.
    this.configurationValidationResult = undefined
    if (!this.started) {
      logger.warn(`${this.logPrefix()} ${moduleName}.stop: Already stopped`)
      return
    }
    if (this.stopping) {
      logger.warn(`${this.logPrefix()} ${moduleName}.stop: Already stopping`)
      return
    }
    this.stopping = true
    this.stopConnectors()
    this.started = false
    this.stopping = false
  }

  public stopConnector (connectorId: number): void {
    if (!this.connectorsStatus.has(connectorId)) {
      logger.error(
        `${this.logPrefix(connectorId)} ${moduleName}.stopConnector: Stopping on non-existent connector`
      )
      throw new BaseError(`Connector ${connectorId.toString()} does not exist`)
    }
    const connectorStatus = this.connectorsStatus.get(connectorId)
    if (connectorStatus?.start === true) {
      connectorStatus.start = false
      // Wake internalStartConnector out of its interruptible sleeps so
      // it observes start=false immediately rather than after the
      // current wait (up to maxDuration seconds) expires.
      this.connectorAbortControllers.get(connectorId)?.abort()
    } else if (connectorStatus?.start === false) {
      logger.warn(
        `${this.logPrefix(connectorId)} ${moduleName}.stopConnector: Already stopped on connector`
      )
    }
  }

  private canStartConnector (connectorId: number): boolean {
    const stopDate = this.connectorsStatus.get(connectorId)?.stopDate
    if (stopDate != null && new Date() > stopDate) {
      logger.info(
        `${this.logPrefix(
          connectorId
        )} ${moduleName}.canStartConnector: Entered in transaction loop while the ATG stop date has been reached`
      )
      return false
    }
    if (!this.chargingStation.inAcceptedState()) {
      logger.error(
        `${this.logPrefix(
          connectorId
        )} ${moduleName}.canStartConnector: Entered in transaction loop while the charging station is not in accepted state`
      )
      return false
    }
    if (!this.chargingStation.isChargingStationAvailable()) {
      logger.info(
        `${this.logPrefix(
          connectorId
        )} ${moduleName}.canStartConnector: Entered in transaction loop while the charging station is unavailable`
      )
      return false
    }
    if (!this.chargingStation.isConnectorAvailable(connectorId)) {
      logger.info(
        `${this.logPrefix(
          connectorId
        )} ${moduleName}.canStartConnector: Entered in transaction loop while the connector ${connectorId.toString()} is unavailable`
      )
      return false
    }
    const connectorStatus = this.chargingStation.getConnectorStatus(connectorId)
    if (connectorStatus?.transactionStarted === true) {
      logger.info(
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        `${this.logPrefix(connectorId)} ${moduleName}.canStartConnector: Entered in transaction loop while a transaction ${connectorStatus.transactionId?.toString()} is already started on connector ${connectorId.toString()}`
      )
      return false
    }
    return true
  }

  private getConnectorStatus (connectorId: number): Status {
    const statusIndex = connectorId - 1
    if (statusIndex < 0) {
      logger.error(
        `${this.logPrefix(connectorId)} ${moduleName}.getConnectorStatus: Invalid connector id`
      )
      throw new BaseError(`Invalid connector id ${connectorId.toString()}`)
    }
    let connectorStatus: Status | undefined
    const statusEntry =
      this.chargingStation.getAutomaticTransactionGeneratorStatuses()?.[statusIndex]
    if (statusEntry != null) {
      connectorStatus = clone(statusEntry)
    } else {
      logger.warn(
        `${this.logPrefix(
          connectorId
        )} ${moduleName}.getConnectorStatus: No status found for connector #${connectorId.toString()} in charging station configuration file. New status will be created`
      )
    }
    if (connectorStatus != null) {
      connectorStatus.startDate = convertToDate(connectorStatus.startDate)
      connectorStatus.lastRunDate = convertToDate(connectorStatus.lastRunDate)
      connectorStatus.stopDate = convertToDate(connectorStatus.stopDate)
      connectorStatus.stoppedDate = convertToDate(connectorStatus.stoppedDate)
      if (
        !this.started &&
        (connectorStatus.start ||
          this.chargingStation.getAutomaticTransactionGeneratorConfiguration()?.enable !== true)
      ) {
        connectorStatus.start = false
      }
    }
    return (
      connectorStatus ?? {
        acceptedAuthorizeRequests: 0,
        acceptedStartTransactionRequests: 0,
        acceptedStopTransactionRequests: 0,
        authorizeRequests: 0,
        rejectedAuthorizeRequests: 0,
        rejectedStartTransactionRequests: 0,
        rejectedStopTransactionRequests: 0,
        skippedConsecutiveTransactions: 0,
        skippedTransactions: 0,
        start: false,
        startTransactionRequests: 0,
        stopTransactionRequests: 0,
      }
    )
  }

  private getRequireAuthorize (): boolean {
    return (
      this.chargingStation.getAutomaticTransactionGeneratorConfiguration()?.requireAuthorize ?? true
    )
  }

  private handleStartTransactionResult (connectorId: number, result: StartTransactionResult): void {
    const connectorStatus = this.connectorsStatus.get(connectorId)
    if (connectorStatus == null) {
      return
    }
    ++connectorStatus.startTransactionRequests
    if (result.accepted) {
      ++connectorStatus.acceptedStartTransactionRequests
    } else {
      logger.warn(
        `${this.logPrefix(connectorId)} ${moduleName}.handleStartTransactionResult: Start transaction rejected`
      )
      ++connectorStatus.rejectedStartTransactionRequests
    }
  }

  private initializeConnectorsStatus (): void {
    for (const { connectorId } of this.chargingStation.iterateConnectors(true)) {
      this.connectorsStatus.set(connectorId, this.getConnectorStatus(connectorId))
    }
  }

  private async internalStartConnector (
    connectorId: number,
    stopAbsoluteDuration?: boolean
  ): Promise<void> {
    this.setStartConnectorStatus(connectorId, stopAbsoluteDuration)
    const connectorStatus = this.connectorsStatus.get(connectorId)
    if (connectorStatus == null) {
      return
    }
    // Abort the previous controller (if any) first to unblock any
    // lingering interruptibleSleep from an earlier invocation on this
    // connector.
    this.connectorAbortControllers.get(connectorId)?.abort()
    const abortController = new AbortController()
    this.connectorAbortControllers.set(connectorId, abortController)
    logger.info(
      `${this.logPrefix(
        connectorId
      )} ${moduleName}.internalStartConnector: Started on connector and will run for ${formatDurationMilliSeconds(
        (connectorStatus.stopDate?.getTime() ?? 0) - (connectorStatus.startDate?.getTime() ?? 0)
      )}`
    )
    try {
      while (
        this.connectorsStatus.get(connectorId)?.start === true &&
        !abortController.signal.aborted
      ) {
        await this.waitChargingStationAvailable(connectorId, abortController.signal)
        await this.waitConnectorAvailable(connectorId, abortController.signal)
        await this.waitRunningTransactionStopped(connectorId, abortController.signal)
        if (!this.canStartConnector(connectorId)) {
          this.stopConnector(connectorId)
          break
        }
        const wait = secondsToMilliseconds(
          randomInt(
            this.chargingStation.getAutomaticTransactionGeneratorConfiguration()
              ?.minDelayBetweenTwoTransactions ?? 0,
            (this.chargingStation.getAutomaticTransactionGeneratorConfiguration()
              ?.maxDelayBetweenTwoTransactions ?? 0) + 1
          )
        )
        logger.info(
          `${this.logPrefix(connectorId)} ${moduleName}.internalStartConnector: Waiting for ${formatDurationMilliSeconds(wait)}`
        )
        await interruptibleSleep(wait, abortController.signal) // NOSONAR -- sequential by design
        const start = secureRandom()
        if (
          start <
          (this.chargingStation.getAutomaticTransactionGeneratorConfiguration()
            ?.probabilityOfStart ?? 0)
        ) {
          connectorStatus.skippedConsecutiveTransactions = 0
          const startResponse = await this.startTransaction(connectorId) // NOSONAR -- sequential by design
          if (startResponse?.accepted === true) {
            const waitTrxEnd = secondsToMilliseconds(
              randomInt(
                this.chargingStation.getAutomaticTransactionGeneratorConfiguration()?.minDuration ??
                  0,
                (this.chargingStation.getAutomaticTransactionGeneratorConfiguration()
                  ?.maxDuration ?? 0) + 1
              )
            )
            logger.info(
              // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
              `${this.logPrefix(connectorId)} ${moduleName}.internalStartConnector: Transaction started with id ${this.chargingStation
                .getConnectorStatus(connectorId)
                ?.transactionId?.toString()} and will stop in ${formatDurationMilliSeconds(waitTrxEnd)}`
            )
            await interruptibleSleep(waitTrxEnd, abortController.signal) // NOSONAR -- sequential by design
            await this.stopTransaction(connectorId) // NOSONAR -- sequential by design
          }
        } else {
          ++connectorStatus.skippedConsecutiveTransactions
          ++connectorStatus.skippedTransactions
          logger.info(
            `${this.logPrefix(connectorId)} ${moduleName}.internalStartConnector: Skipped consecutively ${connectorStatus.skippedConsecutiveTransactions.toString()}/${connectorStatus.skippedTransactions.toString()} transaction(s)`
          )
        }
        connectorStatus.lastRunDate = new Date()
      }
    } finally {
      // Gate all post-loop bookkeeping on ownership of the current
      // controller entry: a concurrent stopConnector→startConnector may
      // have already installed a successor and reset connectorStatus.
      const isOwner = this.connectorAbortControllers.get(connectorId) === abortController
      if (isOwner) {
        this.connectorAbortControllers.delete(connectorId)
        connectorStatus.stoppedDate = new Date()
        logger.info(
          `${this.logPrefix(
            connectorId
          )} ${moduleName}.internalStartConnector: Stopped on connector and lasted for ${formatDurationMilliSeconds(
            connectorStatus.stoppedDate.getTime() - (connectorStatus.startDate?.getTime() ?? 0)
          )}`
        )
        logger.debug(
          `${this.logPrefix(connectorId)} ${moduleName}.internalStartConnector: Stopped with connector status: %j`,
          connectorStatus
        )
        this.chargingStation.emitChargingStationEvent(ChargingStationEvents.updated)
      } else {
        logger.debug(
          `${this.logPrefix(connectorId)} ${moduleName}.internalStartConnector: Exited displaced loop — a successor controller is already installed`
        )
      }
    }
  }

  private readonly logPrefix = (connectorId?: number): string => {
    return logPrefix(
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      ` ${this.chargingStation.stationInfo?.chargingStationId} | ATG${
        connectorId != null ? ` on connector #${connectorId.toString()}` : ''
      }:`
    )
  }

  private readonly onUpdated = (): void => {
    this.configurationValidationResult = undefined
  }

  private setStartConnectorStatus (
    connectorId: number,
    stopAbsoluteDuration = this.chargingStation.getAutomaticTransactionGeneratorConfiguration()
      ?.stopAbsoluteDuration
  ): void {
    const connectorStatus = this.connectorsStatus.get(connectorId)
    if (connectorStatus == null) {
      return
    }
    connectorStatus.startDate = new Date()
    if (stopAbsoluteDuration === false || !isValidDate(connectorStatus.stopDate)) {
      connectorStatus.stopDate = new Date(
        connectorStatus.startDate.getTime() +
          hoursToMilliseconds(
            this.chargingStation.getAutomaticTransactionGeneratorConfiguration()?.stopAfterHours ??
              0
          )
      )
    }
    delete connectorStatus.stoppedDate
    connectorStatus.skippedConsecutiveTransactions = 0
    connectorStatus.start = true
    this.chargingStation.emitChargingStationEvent(ChargingStationEvents.updated)
  }

  private startConnectors (stopAbsoluteDuration?: boolean): void {
    if (
      !isEmpty(this.connectorsStatus) &&
      this.connectorsStatus.size !== this.chargingStation.getNumberOfConnectors()
    ) {
      this.connectorsStatus.clear()
      this.initializeConnectorsStatus()
    }
    for (const { connectorId } of this.chargingStation.iterateConnectors(true)) {
      this.startConnector(connectorId, stopAbsoluteDuration)
    }
  }

  private async startTransaction (connectorId: number): Promise<StartTransactionResult | undefined> {
    const measureId = 'StartTransaction with ATG'
    const beginId = PerformanceStatistics.beginMeasure(measureId)
    let result: StartTransactionResult | undefined
    if (this.chargingStation.hasIdTags()) {
      const idTag = IdTagsCache.getInstance().getIdTag(
        this.chargingStation.getAutomaticTransactionGeneratorConfiguration()?.idTagDistribution ??
          IdTagDistribution.ROUND_ROBIN,
        this.chargingStation,
        connectorId
      )
      const startTransactionLogMsg = `${this.logPrefix(
        connectorId
      )} ${moduleName}.startTransaction: Start transaction with an idTag '${idTag}'`
      if (this.getRequireAuthorize()) {
        return this.startTransactionWithAuthorization(
          connectorId,
          idTag,
          startTransactionLogMsg,
          measureId,
          beginId
        )
      }
      logger.info(startTransactionLogMsg)
      result = await startTransactionOnConnector(this.chargingStation, connectorId, idTag)
      this.handleStartTransactionResult(connectorId, result)
      PerformanceStatistics.endMeasure(measureId, beginId)
      return result
    }
    logger.info(
      `${this.logPrefix(connectorId)} ${moduleName}.startTransaction: Start transaction without an idTag`
    )
    result = await startTransactionOnConnector(this.chargingStation, connectorId)
    this.handleStartTransactionResult(connectorId, result)
    PerformanceStatistics.endMeasure(measureId, beginId)
    return result
  }

  private async startTransactionWithAuthorization (
    connectorId: number,
    idTag: string,
    startTransactionLogMsg: string,
    measureId: string,
    beginId: string
  ): Promise<StartTransactionResult | undefined> {
    const connectorStatus = this.connectorsStatus.get(connectorId)
    if (connectorStatus != null) {
      ++connectorStatus.authorizeRequests
    }
    if (await isIdTagAuthorized(this.chargingStation, connectorId, idTag)) {
      if (connectorStatus != null) {
        ++connectorStatus.acceptedAuthorizeRequests
      }
      logger.info(startTransactionLogMsg)
      const result = await startTransactionOnConnector(this.chargingStation, connectorId, idTag)
      this.handleStartTransactionResult(connectorId, result)
      PerformanceStatistics.endMeasure(measureId, beginId)
      return result
    }
    if (connectorStatus != null) {
      ++connectorStatus.rejectedAuthorizeRequests
    }
    PerformanceStatistics.endMeasure(measureId, beginId)
    return undefined
  }

  private stopConnectors (): void {
    for (const { connectorId } of this.chargingStation.iterateConnectors(true)) {
      this.stopConnector(connectorId)
    }
  }

  private async stopTransaction (
    connectorId: number,
    reason = StopTransactionReason.LOCAL
  ): Promise<StopTransactionResult | undefined> {
    const measureId = 'StopTransaction with ATG'
    const beginId = PerformanceStatistics.beginMeasure(measureId)
    let result: StopTransactionResult | undefined
    if (this.chargingStation.getConnectorStatus(connectorId)?.transactionStarted === true) {
      logger.info(
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        `${this.logPrefix(connectorId)} ${moduleName}.stopTransaction: Stop transaction with id ${this.chargingStation
          .getConnectorStatus(connectorId)
          ?.transactionId?.toString()}`
      )
      result = await stopTransactionOnConnector(this.chargingStation, connectorId, reason)
      const connectorStatus = this.connectorsStatus.get(connectorId)
      if (connectorStatus != null) {
        ++connectorStatus.stopTransactionRequests
        if (result.accepted) {
          ++connectorStatus.acceptedStopTransactionRequests
        } else {
          ++connectorStatus.rejectedStopTransactionRequests
        }
      }
    } else {
      const transactionId = this.chargingStation.getConnectorStatus(connectorId)?.transactionId
      logger.debug(
        `${this.logPrefix(connectorId)} ${moduleName}.stopTransaction: Stopping a not started transaction${
          transactionId != null ? ` with id ${transactionId.toString()}` : ''
        }`
      )
    }
    PerformanceStatistics.endMeasure(measureId, beginId)
    return result
  }

  /**
   * Validates min/max invariants on the ATG configuration so a
   * mis-configured template cannot kill the run loop with a
   * `randomInt(min, max + 1)` RangeError at the first iteration.
   * Memoized per `start()` cycle; reset by `stop()`. Returns `true`
   * when no configuration is present (absence is handled elsewhere
   * with defaulting to 0).
   * @returns `true` when configuration is absent or its min/max
   * invariants hold; `false` when a violation was found and logged.
   */
  private validateConfiguration (): boolean {
    if (this.configurationValidationResult !== undefined) {
      return this.configurationValidationResult
    }
    const config = this.chargingStation.getAutomaticTransactionGeneratorConfiguration()
    if (config == null) {
      this.configurationValidationResult = true
      return true
    }
    const {
      maxDelayBetweenTwoTransactions,
      maxDuration,
      minDelayBetweenTwoTransactions,
      minDuration,
    } = config
    if (!isValidRandomIntBounds(minDelayBetweenTwoTransactions, maxDelayBetweenTwoTransactions)) {
      logger.error(
        `${this.logPrefix()} ${moduleName}.validateConfiguration: invalid bounds minDelayBetweenTwoTransactions=${minDelayBetweenTwoTransactions.toString()}, maxDelayBetweenTwoTransactions=${maxDelayBetweenTwoTransactions.toString()} — aborting connector startup`
      )
      this.configurationValidationResult = false
      return false
    }
    if (!isValidRandomIntBounds(minDuration, maxDuration)) {
      logger.error(
        `${this.logPrefix()} ${moduleName}.validateConfiguration: invalid bounds minDuration=${minDuration.toString()}, maxDuration=${maxDuration.toString()} — aborting connector startup`
      )
      this.configurationValidationResult = false
      return false
    }
    this.configurationValidationResult = true
    return true
  }

  private async waitChargingStationAvailable (
    connectorId: number,
    signal: AbortSignal
  ): Promise<void> {
    let logged = false
    while (!this.chargingStation.isChargingStationAvailable() && !signal.aborted) {
      if (!logged) {
        logger.info(
          `${this.logPrefix(
            connectorId
          )} ${moduleName}.waitChargingStationAvailable: Transaction loop waiting for charging station to be available`
        )
        logged = true
      }
      await interruptibleSleep(Constants.DEFAULT_ATG_WAIT_TIME_MS, signal) // NOSONAR -- sequential by design
    }
  }

  private async waitConnectorAvailable (connectorId: number, signal: AbortSignal): Promise<void> {
    let logged = false
    while (!this.chargingStation.isConnectorAvailable(connectorId) && !signal.aborted) {
      if (!logged) {
        logger.info(
          `${this.logPrefix(
            connectorId
          )} ${moduleName}.waitConnectorAvailable: Transaction loop waiting for connector ${connectorId.toString()} to be available`
        )
        logged = true
      }
      await interruptibleSleep(Constants.DEFAULT_ATG_WAIT_TIME_MS, signal) // NOSONAR -- sequential by design
    }
  }

  private async waitRunningTransactionStopped (
    connectorId: number,
    signal: AbortSignal
  ): Promise<void> {
    let logged = false
    while (!signal.aborted) {
      const transactionStatus = this.chargingStation.getConnectorStatus(connectorId)
      const remoteStartReserved =
        transactionStatus?.transactionPending === true && transactionStatus.remoteStartId != null
      if (transactionStatus?.transactionStarted !== true && !remoteStartReserved) return
      if (!logged) {
        logger.info(
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          `${this.logPrefix(connectorId)} ${moduleName}.waitRunningTransactionStopped: Transaction loop waiting for transaction ${transactionStatus.transactionId?.toString()} on connector ${connectorId.toString()} to be released`
        )
        logged = true
      }
      await interruptibleSleep(Constants.DEFAULT_ATG_WAIT_TIME_MS, signal) // NOSONAR -- sequential by design
    }
  }
}
