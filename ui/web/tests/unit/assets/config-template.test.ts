/**
 * @file Tests for the bundled config template
 * @description The ui/web `config-template.json` is the default runtime config
 *   copied to `public/config.json` at install time. It must stay schema-valid
 *   and ship the modern skin.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { configurationSchema } from 'ui-common'
import { describe, expect, it } from 'vitest'

const templatePath = resolve(__dirname, '../../../src/assets/config-template.json')

describe('config template', () => {
  it('should validate the bundled ui/web config template', () => {
    const raw = JSON.parse(readFileSync(templatePath, 'utf8')) as unknown

    const result = configurationSchema.safeParse(raw)

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.skin).toBe('modern')
    }
  })
})
