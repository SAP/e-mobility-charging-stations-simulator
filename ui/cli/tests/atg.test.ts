/** @file Unit tests for atg command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createAtgCommands } from '../src/commands/atg.js'
import { optionFlags, subcommandNames } from './helpers.js'

await describe('atg commands', async () => {
  const cmd = createAtgCommands(new Command())

  await it('should register the atg command', () => {
    assert.strictEqual(cmd.name(), 'atg')
  })

  await it('should register start and stop subcommands', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['start', 'stop'])
  })

  await it('should register the connector-ids option on start and stop', () => {
    for (const sub of cmd.commands) {
      assert.deepStrictEqual(optionFlags(sub), ['--connector-ids'])
    }
  })
})
