/** @file Unit tests for station command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createStationCommands } from '../src/commands/station.js'
import { getSubcommand, optionFlags, subcommandNames } from './helpers.js'

await describe('station commands', async () => {
  const cmd = createStationCommands(new Command())

  await it('should register the station command', () => {
    assert.strictEqual(cmd.name(), 'station')
  })

  await it('should register add, delete, list, start and stop subcommands', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['add', 'delete', 'list', 'start', 'stop'])
  })

  await it('should register no options on list, start and stop', () => {
    for (const name of ['list', 'start', 'stop']) {
      assert.deepStrictEqual(optionFlags(getSubcommand(cmd, name)), [])
    }
  })

  await it('should register the delete-config option on delete', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'delete')), ['--delete-config'])
  })

  await it('should require template and count and register the remaining add options', () => {
    const add = getSubcommand(cmd, 'add')
    assert.deepStrictEqual(optionFlags(add), [
      '--auto-start',
      '--base-name',
      '--count',
      '--fixed-name',
      '--name-suffix',
      '--ocpp-strict',
      '--persistent-config',
      '--supervision-password',
      '--supervision-url',
      '--supervision-user',
      '--template',
    ])
    const required = add.options.filter(option => option.mandatory).map(option => option.long)
    assert.deepStrictEqual(required.sort(), ['--count', '--template'])
  })
})
