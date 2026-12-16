/** @file Unit tests for transaction command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createTransactionCommands } from '../src/commands/transaction.js'
import { getSubcommand, optionFlags, subcommandNames } from './helpers.js'

await describe('transaction commands', async () => {
  const cmd = createTransactionCommands(new Command())

  await it('should register the transaction command', () => {
    assert.strictEqual(cmd.name(), 'transaction')
  })

  await it('should register start and stop subcommands', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['start', 'stop'])
  })

  await it('should register the start options', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'start')), [
      '--connector-id',
      '--evse-id',
      '--id-tag',
      '--payload',
    ])
  })

  await it('should register the stop options', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'stop')), [
      '--connector-id',
      '--payload',
      '--transaction-id',
    ])
  })
})
