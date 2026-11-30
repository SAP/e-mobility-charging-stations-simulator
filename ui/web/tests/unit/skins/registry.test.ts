/**
 * @file Tests for skin registry
 * @description Tests for the skin registry exports and structure.
 */
import { SKIN_IDS } from 'ui-common'
import { describe, expect, it } from 'vitest'

import { DEFAULT_SKIN } from '@/core/index.js'
import { skins } from '@/skins/registry.js'

describe('registry', () => {
  it('should export DEFAULT_SKIN as modern', () => {
    expect(DEFAULT_SKIN).toBe('modern')
  })

  it('should export at least one skin', () => {
    expect(skins.length).toBeGreaterThanOrEqual(1)
  })

  it('should include the default skin', () => {
    expect(skins.map(s => s.id)).toContain(DEFAULT_SKIN)
  })

  it('should only register ids present in SKIN_IDS', () => {
    const known = new Set<string>(SKIN_IDS)
    for (const skin of skins) {
      expect(known.has(skin.id)).toBe(true)
    }
  })

  it('should register every SKIN_IDS id', () => {
    const registered = new Set(skins.map(s => s.id))
    for (const id of SKIN_IDS) {
      expect(registered.has(id)).toBe(true)
    }
  })

  it('should have required fields for all skins', () => {
    for (const skin of skins) {
      expect(typeof skin.id).toBe('string')
      expect(typeof skin.label).toBe('string')
      expect(typeof skin.loadStyles).toBe('function')
    }
  })

  it('should have unique skin ids', () => {
    const ids = skins.map(s => s.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('should return a promise from loadStyles for each skin', async () => {
    for (const skin of skins) {
      await expect(skin.loadStyles()).resolves.toBeDefined()
    }
  })

  it('should resolve loadLayout to a valid component module', async () => {
    for (const skin of skins) {
      const mod = await skin.loadLayout()
      expect(mod).toBeDefined()
      expect(mod.default).toBeDefined()
      expect(typeof mod.default === 'object' || typeof mod.default === 'function').toBe(true)
    }
  })
})
