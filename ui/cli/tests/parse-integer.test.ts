/** @file Unit tests for parseInteger */

import assert from 'node:assert'
import { describe, it } from 'node:test'

import { parseInteger } from '../src/commands/action.js'

await describe('parseInteger', async () => {
  await it('should parse a valid integer', () => {
    assert.strictEqual(parseInteger('42'), 42)
  })

  await it('should parse a negative integer', () => {
    assert.strictEqual(parseInteger('-7'), -7)
  })

  await it('should throw the default message on an invalid value', () => {
    assert.throws(() => parseInteger('abc'), {
      message: "Expected integer, got 'abc'",
    })
  })

  await it('should use the provided label in the error message', () => {
    assert.throws(() => parseInteger('abc', '--count'), {
      message: "--count: expected integer, got 'abc'",
    })
  })

  await it('should ignore a non-string previous value in the error message', () => {
    assert.throws(() => parseInteger('abc', 5), {
      message: "Expected integer, got 'abc'",
    })
  })
})
