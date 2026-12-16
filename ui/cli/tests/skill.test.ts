/** @file Unit tests for skill command definitions */

import assert from 'node:assert'
import { describe, it } from 'node:test'

import { createSkillCommands } from '../src/commands/skill.js'
import { getSubcommand, optionFlags, subcommandNames } from './helpers.js'

await describe('skill commands', async () => {
  const cmd = createSkillCommands()

  await it('should register the skill command', () => {
    assert.strictEqual(cmd.name(), 'skill')
  })

  await it('should register install and show subcommands', () => {
    assert.deepStrictEqual(subcommandNames(cmd), ['install', 'show'])
  })

  await it('should register force and global options on install', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'install')), ['--force', '--global'])
  })

  await it('should register no options on show', () => {
    assert.deepStrictEqual(optionFlags(getSubcommand(cmd, 'show')), [])
  })
})
