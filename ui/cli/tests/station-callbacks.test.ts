/** @file Behavioral tests for station command callbacks */

import { Command } from 'commander'
import assert from 'node:assert'
import { beforeEach, describe, it, mock } from 'node:test'
import { ProcedureName } from 'ui-common'

const runAction =
  mock.fn<
    (
      program: Command,
      procedureName: ProcedureName,
      payload: Record<string, unknown>,
      rawPayload?: string,
      config?: unknown
    ) => Promise<void>
  >()
const parseInteger = mock.fn((value: string) => Number(value))

// Node 22 (CI matrix) ignores mock.module options.exports; namedExports is the only
// option functional on the supported Node matrix (deprecated in the Node 26 types).
/* eslint-disable @typescript-eslint/no-deprecated -- see above */
mock.module('../src/commands/action.js', { namedExports: { parseInteger, runAction } })
/* eslint-enable @typescript-eslint/no-deprecated */

const { createStationCommands } = await import('../src/commands/station.js')

const buildProgram = (): Command => {
  const program = new Command()
  program.exitOverride()
  program.addCommand(createStationCommands(program))
  return program
}

await describe('station callbacks', async () => {
  beforeEach(() => {
    runAction.mock.resetCalls()
  })

  await it('should list stations', async () => {
    await buildProgram().parseAsync(['station', 'list'], { from: 'user' })
    assert.strictEqual(runAction.mock.callCount(), 1)
    const [program, procedureName, payload] = runAction.mock.calls[0].arguments
    assert.strictEqual(procedureName, ProcedureName.LIST_CHARGING_STATIONS)
    assert.deepStrictEqual(payload, {})
    assert.ok(program instanceof Command)
  })

  await it('should start stations with supplied hash IDs', async () => {
    await buildProgram().parseAsync(['station', 'start', 'aaa', 'bbb'], { from: 'user' })
    assert.strictEqual(runAction.mock.callCount(), 1)
    const [, procedureName, payload] = runAction.mock.calls[0].arguments
    assert.strictEqual(procedureName, ProcedureName.START_CHARGING_STATION)
    assert.deepStrictEqual(payload, { hashIds: ['aaa', 'bbb'] })
  })

  await it('should stop stations with supplied hash IDs', async () => {
    await buildProgram().parseAsync(['station', 'stop', 'aaa'], { from: 'user' })
    assert.strictEqual(runAction.mock.callCount(), 1)
    const [, procedureName, payload] = runAction.mock.calls[0].arguments
    assert.strictEqual(procedureName, ProcedureName.STOP_CHARGING_STATION)
    assert.deepStrictEqual(payload, { hashIds: ['aaa'] })
  })

  await it('should add stations with template, count and selected options', async () => {
    await buildProgram().parseAsync(
      ['station', 'add', '-t', 'TPL', '-n', '2', '--auto-start', '--supervision-url', 'http://u'],
      { from: 'user' }
    )
    assert.strictEqual(runAction.mock.callCount(), 1)
    const [, procedureName, payload] = runAction.mock.calls[0].arguments
    assert.strictEqual(procedureName, ProcedureName.ADD_CHARGING_STATIONS)
    assert.deepStrictEqual(payload, {
      numberOfStations: 2,
      options: { autoStart: true, supervisionUrls: 'http://u' },
      template: 'TPL',
    })
  })

  await it('should delete stations with configuration flag and hash IDs', async () => {
    await buildProgram().parseAsync(['station', 'delete', '--delete-config', 'aaa'], {
      from: 'user',
    })
    assert.strictEqual(runAction.mock.callCount(), 1)
    const [, procedureName, payload] = runAction.mock.calls[0].arguments
    assert.strictEqual(procedureName, ProcedureName.DELETE_CHARGING_STATIONS)
    assert.deepStrictEqual(payload, { deleteConfiguration: true, hashIds: ['aaa'] })
  })
})
