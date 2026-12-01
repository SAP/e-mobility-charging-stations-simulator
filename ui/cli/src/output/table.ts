import chalk from 'chalk'
import process from 'node:process'
import { type ResponsePayload, ResponseStatus } from 'ui-common'

import { borderlessTable, truncateId } from './format.js'
import { tryRenderPayload } from './renderers.js'

const hasHashIdsSucceeded = (payload: ResponsePayload): boolean =>
  payload.hashIdsSucceeded != null && payload.hashIdsSucceeded.length > 0

const hasHashIdsFailed = (payload: ResponsePayload): boolean =>
  payload.hashIdsFailed != null && payload.hashIdsFailed.length > 0

const renderSucceeded = (payload: ResponsePayload): void => {
  const ids = payload.hashIdsSucceeded
  if (ids == null || ids.length === 0) return
  process.stdout.write(chalk.green(`✓ Succeeded (${ids.length.toString()}):\n`))
  const table = borderlessTable(['Hash ID'])
  for (const id of ids) {
    table.push([truncateId(id)])
  }
  process.stdout.write(table.toString() + '\n')
}

const renderFailed = (payload: ResponsePayload): void => {
  const ids = payload.hashIdsFailed
  if (ids == null || ids.length === 0) return
  process.stderr.write(chalk.red(`✗ Failed (${ids.length.toString()}):\n`))
  if (payload.responsesFailed != null && payload.responsesFailed.length > 0) {
    const table = borderlessTable(['Hash ID', 'Error'])
    for (const entry of payload.responsesFailed) {
      table.push([truncateId(entry.hashId ?? '(unknown)'), entry.errorMessage ?? 'Unknown error'])
    }
    process.stderr.write(table.toString() + '\n')
    return
  }
  const table = borderlessTable(['Hash ID'])
  for (const id of ids) {
    table.push([truncateId(id)])
  }
  process.stderr.write(table.toString() + '\n')
}

export const outputTable = (payload: ResponsePayload): void => {
  if (tryRenderPayload(payload)) return

  if (hasHashIdsSucceeded(payload)) renderSucceeded(payload)
  if (hasHashIdsFailed(payload)) renderFailed(payload)

  if (!hasHashIdsSucceeded(payload) && !hasHashIdsFailed(payload)) {
    displayGenericPayload(payload)
  }
}

const displayGenericPayload = (payload: ResponsePayload): void => {
  const { status, ...rest } = payload
  const meaningful = Object.fromEntries(
    Object.entries(rest).filter(([, v]) => v != null && !(Array.isArray(v) && v.length === 0))
  )
  if (Object.keys(meaningful).length > 0) {
    process.stdout.write(JSON.stringify(meaningful, null, 2) + '\n')
  } else if (status === ResponseStatus.SUCCESS) {
    process.stdout.write(chalk.green('✓ Success\n'))
  } else {
    const label =
      typeof status === 'string' && status.length > 0
        ? status.charAt(0).toUpperCase() + status.slice(1)
        : 'Failure'
    process.stderr.write(chalk.red(`✗ ${label}\n`))
  }
}
