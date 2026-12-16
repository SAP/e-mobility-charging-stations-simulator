/** @file Unit tests for simulator command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createSimulatorCommands } from '../src/commands/simulator.js'
import { optionFlags, subcommandNames } from './helpers.js'

await describe('simulator commands', async () => {
  const cmd = createSimulatorCommands(new Command())

  await it('should register the simulator command', () => {
    assert.strictEqual(cmd.name(), 'simulator')
  })

  await it('should register start, state and stop subcommands', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['start', 'state', 'stop'])
  })

  await it('should register no options on start, state and stop', () => {
    for (const sub of cmd.commands) {
      assert.deepStrictEqual(optionFlags(sub), [])
    }
  })
})
