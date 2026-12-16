/** @file Unit tests for performance command definitions */

import { Command } from 'commander'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createPerformanceCommands } from '../src/commands/performance.js'
import { getSubcommand, optionFlags, subcommandNames } from './helpers.js'

await describe('performance commands', async () => {
  const cmd = createPerformanceCommands(new Command())

  await it('should register the performance command', () => {
    assert.strictEqual(cmd.name(), 'performance')
  })

  await it('should register the stats subcommand', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['stats'])
  })

  await it('should register no options on stats', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'stats')), [])
  })
})
