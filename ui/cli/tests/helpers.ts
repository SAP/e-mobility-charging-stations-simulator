import type { Command } from 'commander'

import assert from 'node:assert'
import process from 'node:process'

export const captureStream = (stream: 'stderr' | 'stdout', fn: () => void): string => {
  const target = stream === 'stdout' ? process.stdout : process.stderr
  const chunks: string[] = []
  const original = target.write.bind(target)
  target.write = (chunk: string): boolean => {
    chunks.push(chunk)
    return true
  }
  try {
    fn()
  } finally {
    target.write = original
  }
  return chunks.join('')
}

// Returns the subcommand registered under name, failing the test if absent.
export const getSubcommand = (cmd: Command, name: string): Command => {
  const sub = cmd.commands.find(candidate => candidate.name() === name)
  assert.ok(sub, `missing subcommand: ${name}`)
  return sub
}

// Sorted names of a command's registered subcommands.
export const subcommandNames = (cmd: Command): string[] =>
  cmd.commands.map(sub => sub.name()).sort()

// Sorted long or short flag of each option registered on a command.
export const optionFlags = (cmd: Command): string[] =>
  cmd.options
    .map(option => option.long ?? option.short)
    .filter((flag): flag is string => flag != null)
    .sort()
