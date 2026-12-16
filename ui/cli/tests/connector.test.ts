/** @file Unit tests for connector command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createConnectorCommands } from '../src/commands/connector.js'
import { optionFlags, subcommandNames } from './helpers.js'

await describe('connector commands', async () => {
  const cmd = createConnectorCommands(new Command())

  await it('should register the connector command', () => {
    assert.strictEqual(cmd.name(), 'connector')
  })

  await it('should register lock and unlock subcommands', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['lock', 'unlock'])
  })

  await it('should require the connector-id option on lock and unlock', () => {
    for (const sub of cmd.commands) {
      assert.deepStrictEqual(optionFlags(sub), ['--connector-id'])
      assert.strictEqual(sub.options[0]?.mandatory, true)
    }
  })
})
