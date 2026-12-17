import assert from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Readable } from 'node:stream'
import { afterEach, describe, it } from 'node:test'

import { resolvePayload } from '../src/commands/resolve-payload.js'

await describe('resolvePayload', async () => {
  await describe('inline JSON', async () => {
    await it('parses valid JSON object', async () => {
      const result = await resolvePayload('{"key":"value"}')
      assert.deepStrictEqual(result, { key: 'value' })
    })

    await it('trims whitespace', async () => {
      const result = await resolvePayload('  {"key":"value"}  ')
      assert.deepStrictEqual(result, { key: 'value' })
    })

    await it('rejects invalid JSON', async () => {
      await assert.rejects(
        () => resolvePayload('not json'),
        (error: Error) => {
          assert.ok(error.message.includes('Invalid JSON payload'))
          return true
        }
      )
    })

    await it('rejects JSON array', async () => {
      await assert.rejects(
        () => resolvePayload('[1,2,3]'),
        (error: Error) => {
          assert.ok(error.message.includes('must be a JSON object'))
          return true
        }
      )
    })

    await it('rejects JSON string', async () => {
      await assert.rejects(
        () => resolvePayload('"hello"'),
        (error: Error) => {
          assert.ok(error.message.includes('must be a JSON object'))
          return true
        }
      )
    })

    await it('rejects empty string', async () => {
      await assert.rejects(
        () => resolvePayload(''),
        (error: Error) => {
          assert.ok(error.message.includes('Empty payload'))
          return true
        }
      )
    })

    await it('rejects whitespace-only string', async () => {
      await assert.rejects(
        () => resolvePayload('   '),
        (error: Error) => {
          assert.ok(error.message.includes('Empty payload'))
          return true
        }
      )
    })
  })

  await describe('@file', async () => {
    let tmpDir: string

    await it('reads JSON from file', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'evse-cli-test-'))
      const filePath = join(tmpDir, 'test.json')
      writeFileSync(filePath, '{"fromFile":true}', 'utf8')

      const result = await resolvePayload(`@${filePath}`)
      assert.deepStrictEqual(result, { fromFile: true })

      rmSync(tmpDir, { recursive: true })
    })

    await it('rejects missing file', async () => {
      await assert.rejects(
        () => resolvePayload('@/nonexistent/path.json'),
        (error: Error) => {
          assert.ok(error.message.includes('ENOENT'))
          return true
        }
      )
    })

    await it('rejects empty path after @', async () => {
      await assert.rejects(
        () => resolvePayload('@'),
        (error: Error) => {
          assert.ok(error.message.includes('Missing file path after @'))
          return true
        }
      )
    })

    await it('rejects file with invalid JSON', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'evse-cli-test-'))
      const filePath = join(tmpDir, 'bad.json')
      writeFileSync(filePath, 'not json', 'utf8')

      await assert.rejects(
        () => resolvePayload(`@${filePath}`),
        (error: Error) => {
          assert.ok(error.message.includes('Invalid JSON payload'))
          return true
        }
      )

      rmSync(tmpDir, { recursive: true })
    })
  })

  await describe('stdin', async () => {
    const originalStdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin')

    afterEach(() => {
      // process.stdin is an accessor on modern Node; restore the original descriptor.
      if (originalStdinDescriptor != null) {
        Object.defineProperty(process, 'stdin', originalStdinDescriptor)
      }
    })

    const setStdin = (content: string): void => {
      Object.defineProperty(process, 'stdin', {
        configurable: true,
        value: Readable.from([content]),
      })
    }

    await it('should read a valid JSON object from stdin', async () => {
      setStdin('{"key":"value"}')
      const result = await resolvePayload('-')
      assert.deepStrictEqual(result, { key: 'value' })
    })

    await it('should trim whitespace from stdin payload', async () => {
      setStdin('  {"key":"value"}  ')
      const result = await resolvePayload('-')
      assert.deepStrictEqual(result, { key: 'value' })
    })

    await it('should reject invalid JSON from stdin', async () => {
      setStdin('not json')
      await assert.rejects(
        () => resolvePayload('-'),
        (error: Error) => {
          assert.ok(error.message.includes('Invalid JSON payload'))
          return true
        }
      )
    })

    await it('should reject empty stdin', async () => {
      setStdin('')
      await assert.rejects(
        () => resolvePayload('-'),
        (error: Error) => {
          assert.ok(error.message.includes('Empty payload'))
          return true
        }
      )
    })

    await it('should reject whitespace-only stdin', async () => {
      setStdin('   ')
      await assert.rejects(
        () => resolvePayload('-'),
        (error: Error) => {
          assert.ok(error.message.includes('Empty payload'))
          return true
        }
      )
    })
  })
})
