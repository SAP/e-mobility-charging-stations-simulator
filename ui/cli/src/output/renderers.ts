import type { ResponsePayload } from 'ui-common'

import chalk from 'chalk'
import process from 'node:process'
import { WebSocketReadyState } from 'ui-common'

import type { StationListPayload } from '../types.js'

import {
  borderlessTable,
  EMPTY_VALUE_PLACEHOLDER,
  formatConnectors,
  fuzzyTime,
  statusIcon,
  stripTemplateSuffix,
  truncateId,
  wsIcon,
} from './format.js'

type PerformancePayload = ResponsePayload & {
  performanceStatistics: unknown[]
}

type SimulatorStatePayload = ResponsePayload & {
  state: {
    configuration?: {
      supervisionUrls?: string | string[]
      worker?: { elementsPerWorker?: string; processType?: string }
    }
    started: boolean
    templateStatistics: Record<
      string,
      {
        added: number
        configured: number
        indexes: number[]
        provisioned: number
        started: number
      }
    >
    version: string
  }
}

type TemplatePayload = ResponsePayload & {
  templates: string[]
}

const isPerformanceStats = (p: ResponsePayload): p is PerformancePayload =>
  'performanceStatistics' in p && Array.isArray(p.performanceStatistics)

const isSimulatorState = (p: ResponsePayload): p is SimulatorStatePayload => {
  if (!('state' in p) || p.state == null || typeof p.state !== 'object') return false
  const state = p.state as Record<string, unknown>
  return (
    'version' in state &&
    'templateStatistics' in state &&
    typeof state.templateStatistics === 'object' &&
    state.templateStatistics != null
  )
}

const isStationList = (p: ResponsePayload): p is StationListPayload =>
  'chargingStations' in p && Array.isArray(p.chargingStations)

const isTemplateList = (p: ResponsePayload): p is TemplatePayload =>
  'templates' in p && Array.isArray(p.templates)

const renderPerformanceStats = (payload: PerformancePayload): void => {
  const stats = payload.performanceStatistics
  if (stats.length === 0) {
    process.stdout.write(chalk.dim('No performance statistics collected\n'))
    return
  }
  process.stdout.write(JSON.stringify(stats, null, 2) + '\n')
}

type SimulatorState = SimulatorStatePayload['state']
type TemplateStatistics = SimulatorState['templateStatistics']

const renderWorkerLine = (state: SimulatorState): void => {
  const w = state.configuration?.worker
  if (w == null) return
  process.stdout.write(
    `  Worker     ${w.processType ?? EMPTY_VALUE_PLACEHOLDER} (${w.elementsPerWorker ?? EMPTY_VALUE_PLACEHOLDER})\n`
  )
}

const renderSupervisionUrls = (state: SimulatorState): void => {
  const urlsRaw = state.configuration?.supervisionUrls
  if (urlsRaw == null || urlsRaw.length === 0) return
  const urls = Array.isArray(urlsRaw) ? urlsRaw : [urlsRaw]
  process.stdout.write(`  CSMS       ${chalk.dim(urls.join(', '))}\n`)
}

const statCell = (value: number, greenPositive: boolean): string => {
  if (value > 0) {
    return greenPositive ? chalk.green(value.toString()) : value.toString()
  }
  return chalk.dim('0')
}

const renderTemplateStats = (stats: TemplateStatistics): void => {
  const activeTemplates = Object.entries(stats).filter(([, s]) => s.added > 0 || s.provisioned > 0)
  if (activeTemplates.length === 0) return
  process.stdout.write(chalk.bold('\nTemplates\n'))
  const table = borderlessTable(['Name', 'Added', 'Started', 'Provisioned', 'Configured'])
  for (const [name, s] of activeTemplates) {
    table.push([
      stripTemplateSuffix(name),
      statCell(s.added, true),
      statCell(s.started, true),
      statCell(s.provisioned, false),
      statCell(s.configured, false),
    ])
  }
  process.stdout.write(`${table.toString()}\n`)
}

const renderSimulatorState = (payload: SimulatorStatePayload): void => {
  const { state } = payload
  const stats = state.templateStatistics

  process.stdout.write(chalk.bold('Simulator\n'))
  process.stdout.write(
    `  Status     ${statusIcon(state.started)} ${state.started ? 'started' : 'stopped'}\n`
  )
  process.stdout.write(`  Version    ${state.version}\n`)
  renderWorkerLine(state)
  renderSupervisionUrls(state)
  renderTemplateStats(stats)

  const totalAdded = Object.values(stats).reduce((sum, s) => sum + s.added, 0)
  const totalStarted = Object.values(stats).reduce((sum, s) => sum + s.started, 0)
  process.stdout.write(
    chalk.dim(
      `\n${totalAdded.toString()} station${totalAdded !== 1 ? 's' : ''} added, ${totalStarted.toString()} started\n`
    )
  )
}

const renderStationList = (payload: StationListPayload): void => {
  const stations = payload.chargingStations
  if (stations.length === 0) {
    process.stdout.write(chalk.dim('No charging stations\n'))
    return
  }

  const table = borderlessTable([
    '',
    'Name',
    'Hash ID',
    'Reg',
    'WS',
    'Connectors',
    'OCPP',
    'Template',
    'Updated',
  ])
  for (const cs of stations) {
    const si = cs.stationInfo
    const reg = cs.bootNotificationResponse?.status
    table.push([
      statusIcon(cs.started),
      si.chargingStationId,
      chalk.dim(truncateId(si.hashId)),
      reg ?? chalk.dim(EMPTY_VALUE_PLACEHOLDER),
      wsIcon(cs.wsState),
      formatConnectors(cs.evses ?? [], cs.connectors ?? []),
      chalk.dim(si.ocppVersion ?? EMPTY_VALUE_PLACEHOLDER),
      chalk.dim(stripTemplateSuffix(si.templateName)),
      fuzzyTime(cs.timestamp),
    ])
  }
  process.stdout.write(`${table.toString()}\n`)

  const started = stations.filter(s => s.started).length
  const connected = stations.filter(s => s.wsState === WebSocketReadyState.OPEN).length
  process.stdout.write(
    chalk.dim(
      `\n${stations.length.toString()} station${stations.length !== 1 ? 's' : ''} (${started.toString()} started, ${connected.toString()} connected)\n`
    )
  )
}

const renderTemplateList = (payload: TemplatePayload): void => {
  const templates = payload.templates
  if (templates.length === 0) {
    process.stdout.write(chalk.dim('No templates available\n'))
    return
  }
  for (const t of templates) {
    process.stdout.write(`${t}\n`)
  }
  process.stdout.write(
    chalk.dim(`\n${templates.length.toString()} template${templates.length !== 1 ? 's' : ''}\n`)
  )
}

export const tryRenderPayload = (payload: ResponsePayload): boolean => {
  if (isStationList(payload)) {
    renderStationList(payload)
    return true
  }
  if (isTemplateList(payload)) {
    renderTemplateList(payload)
    return true
  }
  if (isSimulatorState(payload)) {
    renderSimulatorState(payload)
    return true
  }
  if (isPerformanceStats(payload)) {
    renderPerformanceStats(payload)
    return true
  }
  return false
}
