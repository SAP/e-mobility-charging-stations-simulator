/** @file Unit tests for supervision command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createSupervisionCommands } from '../src/commands/supervision.js'
import { getSubcommand, optionFlags, subcommandNames } from './helpers.js'

await describe('supervision commands', async () => {
  const cmd = createSupervisionCommands(new Command())

  await it('should register the supervision command', () => {
    assert.strictEqual(cmd.name(), 'supervision')
  })

  await it('should register the set-url subcommand', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['set-url'])
  })

  await it('should require supervision-url and register the credential options', () => {
    const sub = getSubcommand(cmd, 'set-url')
    assert.deepStrictEqual(optionFlags(sub), [
      '--supervision-password',
      '--supervision-url',
      '--supervision-user',
    ])
    const required = sub.options.filter(option => option.mandatory).map(option => option.long)
    assert.deepStrictEqual(required, ['--supervision-url'])
  })
})
