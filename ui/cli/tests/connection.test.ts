/** @file Unit tests for connection command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createConnectionCommands } from '../src/commands/connection.js'
import { optionFlags, subcommandNames } from './helpers.js'

await describe('connection commands', async () => {
  const cmd = createConnectionCommands(new Command())

  await it('should register the connection command', () => {
    assert.strictEqual(cmd.name(), 'connection')
  })

  await it('should register close and open subcommands', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['close', 'open'])
  })

  await it('should register no options on close and open', () => {
    for (const sub of cmd.commands) {
      assert.deepStrictEqual(optionFlags(sub), [])
    }
  })
})
