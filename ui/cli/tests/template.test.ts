/** @file Unit tests for template command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createTemplateCommands } from '../src/commands/template.js'
import { getSubcommand, optionFlags, subcommandNames } from './helpers.js'

await describe('template commands', async () => {
  const cmd = createTemplateCommands(new Command())

  await it('should register the template command', () => {
    assert.strictEqual(cmd.name(), 'template')
  })

  await it('should register the list subcommand', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['list'])
  })

  await it('should register no options on list', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'list')), [])
  })
})
