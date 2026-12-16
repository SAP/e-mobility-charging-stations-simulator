/** @file Unit tests for ocpp command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createOcppCommands } from '../src/commands/ocpp.js'
import { getSubcommand, optionFlags, subcommandNames } from './helpers.js'

const SIMPLE_OCPP_COMMANDS = [
  'boot-notification',
  'diagnostics-status-notification',
  'firmware-status-notification',
  'get-15118-ev-certificate',
  'get-certificate-status',
  'heartbeat',
  'log-status-notification',
  'notify-customer-information',
  'notify-report',
  'security-event-notification',
  'sign-certificate',
  'transaction-event',
]

await describe('ocpp commands', async () => {
  const cmd = createOcppCommands(new Command())

  await it('should register the ocpp command', () => {
    assert.strictEqual(cmd.name(), 'ocpp')
  })

  await it('should register every subcommand', () => {
    assert.deepStrictEqual(
      subcommandNames(cmd),
      [
        ...SIMPLE_OCPP_COMMANDS,
        'authorize',
        'data-transfer',
        'meter-values',
        'status-notification',
      ].sort()
    )
  })

  await it('should register the authorize options', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'authorize')), ['--id-tag', '--payload'])
  })

  await it('should register the data-transfer options', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'data-transfer')), [
      '--data',
      '--message-id',
      '--payload',
      '--vendor-id',
    ])
  })

  await it('should register the meter-values options', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'meter-values')), [
      '--connector-id',
      '--evse-id',
      '--payload',
    ])
  })

  await it('should register the status-notification options', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'status-notification')), [
      '--connector-id',
      '--error-code',
      '--evse-id',
      '--payload',
      '--status',
    ])
  })

  await it('should register only the payload option on simple subcommands', () => {
    for (const name of SIMPLE_OCPP_COMMANDS) {
      assert.deepStrictEqual(optionFlags(getSubcommand(cmd, name)), ['--payload'], name)
    }
  })
})
