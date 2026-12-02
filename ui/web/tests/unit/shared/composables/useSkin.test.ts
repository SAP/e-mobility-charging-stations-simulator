/// <reference lib="es2024.promise" />

/**
 * @file Tests for useSkin composable
 * @description Tests for the useSkin shared composable.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as RegistryModule from '@/skins/registry.js'

import { DEFAULT_SKIN, SKIN_STORAGE_KEY } from '@/core/index.js'
import { useSkin } from '@/shared/composables/useSkin.js'
import { skins } from '@/skins/registry.js'

vi.mock('@/skins/registry.js', async importOriginal => {
  const original = await importOriginal<typeof RegistryModule>()
  return {
    ...original,
    skins: [
      {
        id: 'modern',
        label: 'Modern',
        loadLayout: vi.fn().mockResolvedValue({ default: { name: 'StubLayout' } }),
        loadStyles: vi.fn().mockResolvedValue(undefined),
      },
      // Test fixture id — deliberately not a SkinName at runtime.
      {
        id: 'test-fixture',
        label: 'Test Fixture',
        loadLayout: vi.fn().mockResolvedValue({ default: { name: 'StubLayout' } }),
        loadStyles: vi.fn().mockResolvedValue(undefined),
      },
    ],
  }
})

describe('useSkin', () => {
  beforeEach(async () => {
    // Reset module-level singleton state to default
    const { activeSkinId, switchSkin } = useSkin()
    if ((activeSkinId.value as string) !== DEFAULT_SKIN) {
      await switchSkin(DEFAULT_SKIN)
    }
    localStorage.clear()
  })

  afterEach(() => {
    document.documentElement.removeAttribute('data-skin')
    document.documentElement.removeAttribute('data-theme')
  })

  it('should return activeSkinId defaulting to DEFAULT_SKIN', () => {
    const { activeSkinId } = useSkin()
    expect(activeSkinId.value).toBe(DEFAULT_SKIN)
  })

  it('should return the available skins exposed by the configured registry', () => {
    const { availableSkins: skinsList } = useSkin()
    expect(skinsList).toHaveLength(2)
    expect(skinsList.map(s => s.id).sort()).toEqual(['modern', 'test-fixture'])
  })

  it('should return switchSkin function', () => {
    const { switchSkin } = useSkin()
    expect(typeof switchSkin).toBe('function')
  })

  it('should not update activeSkinId when loadStyles rejects', async () => {
    const fixtureSkin = skins.find(s => (s.id as string) === 'test-fixture')
    expect(fixtureSkin).toBeDefined()
    if (fixtureSkin == null) return
    vi.mocked(fixtureSkin.loadStyles).mockRejectedValueOnce(new Error('CSS not found'))
    const { activeSkinId, switchSkin } = useSkin()
    const result = await switchSkin('test-fixture')
    expect(result).toBe(false)
    expect(activeSkinId.value).toBe('modern')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBeNull()
  })

  it('should guard against concurrent switchSkin calls', async () => {
    const { activeSkinId, switchSkin } = useSkin()
    const fixtureSkin = skins.find(s => (s.id as string) === 'test-fixture')
    expect(fixtureSkin).toBeDefined()
    if (fixtureSkin == null) return
    vi.mocked(fixtureSkin.loadStyles).mockClear()
    let resolveLoad!: () => void
    vi.mocked(fixtureSkin.loadStyles).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveLoad = resolve
        })
    )
    const first = switchSkin('test-fixture')
    const second = switchSkin('test-fixture')
    expect(activeSkinId.value).toBe('modern')
    resolveLoad()
    await first
    await second
    expect(activeSkinId.value).toBe('test-fixture')
    expect(fixtureSkin.loadStyles).toHaveBeenCalledTimes(1)
  })

  it('should skip loadStyles when the skin is already active', async () => {
    const modernSkin = skins.find(s => (s.id as string) === 'modern')
    expect(modernSkin).toBeDefined()
    if (modernSkin == null) return
    vi.mocked(modernSkin.loadStyles).mockClear()
    const { activeSkinId, switchSkin } = useSkin()
    await switchSkin('modern')
    expect(modernSkin.loadStyles).not.toHaveBeenCalled()
    expect(activeSkinId.value).toBe('modern')
  })

  it('should update activeSkinId on successful skin switch', async () => {
    const { activeSkinId, switchSkin } = useSkin()
    await switchSkin('test-fixture')
    expect(activeSkinId.value).toBe('test-fixture')
  })

  it('should persist the active skin to localStorage', async () => {
    const { switchSkin } = useSkin()
    await switchSkin('test-fixture')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBe('"test-fixture"')
  })

  it('should ignore invalid skin id', async () => {
    const { activeSkinId, switchSkin } = useSkin()
    const before = activeSkinId.value
    const result = await switchSkin('nonexistent')
    expect(result).toBe(false)
    expect(activeSkinId.value).toBe(before)
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBeNull()
  })

  it('should return true without reload when switching to already-active skin', async () => {
    const { activeSkinId, switchSkin } = useSkin()
    const before = activeSkinId.value
    const result = await switchSkin(before)
    expect(result).toBe(true)
    expect(activeSkinId.value).toBe(before)
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBeNull()
  })

  it('should return the singleton activeSkinId regardless of later localStorage writes', () => {
    localStorage.setItem(SKIN_STORAGE_KEY, '"test-fixture"')
    const { activeSkinId } = useSkin()
    expect(activeSkinId.value).toBe('modern')
  })

  it('should set data-skin attribute on document element after switch', async () => {
    const { switchSkin } = useSkin()
    await switchSkin('test-fixture')
    expect(document.documentElement.getAttribute('data-skin')).toBe('test-fixture')
  })

  it('should handle corrupted localStorage value gracefully', () => {
    // Manually set a non-JSON value
    localStorage.setItem(SKIN_STORAGE_KEY, 'not-valid-json{')
    // Re-call useSkin — the singleton already initialized, so this tests
    // the getFromLocalStorage fallback path
    const { activeSkinId } = useSkin()
    expect(activeSkinId.value).toBe('modern')
  })

  it('should remove skin-error-reload-count from sessionStorage on successful switch', async () => {
    sessionStorage.setItem('skin-error-reload-count', '2')
    const { switchSkin } = useSkin()
    await switchSkin('test-fixture')
    expect(sessionStorage.getItem('skin-error-reload-count')).toBeNull()
  })

  it('should remove skin-error-reload-count from sessionStorage when switching to already-active skin', async () => {
    sessionStorage.setItem('skin-error-reload-count', '1')
    const { activeSkinId, switchSkin } = useSkin()
    await switchSkin(activeSkinId.value)
    expect(sessionStorage.getItem('skin-error-reload-count')).toBeNull()
  })
  it('should return false when same-skin styles fail to load', async () => {
    // Fresh module: loadedSkins is private to the singleton, so inspect a cold instance.
    vi.resetModules()
    const { useSkin: freshUseSkin } = await import('@/shared/composables/useSkin.js')
    const { skins: freshSkins } = await import('@/skins/registry.js')
    const modernMock = freshSkins.find(s => (s.id as string) === 'modern')
    expect(modernMock).toBeDefined()
    if (modernMock == null) return
    localStorage.clear()
    vi.mocked(modernMock.loadStyles).mockRejectedValueOnce(new Error('CSS load failed'))
    const { activeSkinId, switchSkin } = freshUseSkin()
    const result = await switchSkin('modern')
    expect(result).toBe(false)
    expect(activeSkinId.value).toBe('modern')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBeNull()
  })
  it('should not inherit a failed different-skin switch for the already-active skin', async () => {
    // Concurrent no-op same-skin call must keep its honest same-skin outcome.
    vi.resetModules()
    const { useSkin: freshUseSkin } = await import('@/shared/composables/useSkin.js')
    const { skins: freshSkins } = await import('@/skins/registry.js')
    const fixtureMock = freshSkins.find(s => (s.id as string) === 'test-fixture')
    expect(fixtureMock).toBeDefined()
    if (fixtureMock == null) return
    let rejectLoad!: (e: Error) => void
    vi.mocked(fixtureMock.loadStyles).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectLoad = reject
        })
    )
    localStorage.clear()
    const { activeSkinId, switchSkin } = freshUseSkin()
    const aPromise = switchSkin('test-fixture')
    const bPromise = switchSkin('modern')
    rejectLoad(new Error('CSS load failed'))
    const [aResult, bResult] = await Promise.all([aPromise, bPromise])
    expect(aResult).toBe(false)
    expect(bResult).toBe(true)
    expect(activeSkinId.value).toBe('modern')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBeNull()
  })

  it('should return false for the requested skin when the concurrent in-flight one fails', async () => {
    // Concurrent caller for the SAME target shares the honest in-flight outcome.
    vi.resetModules()
    const { useSkin: freshUseSkin } = await import('@/shared/composables/useSkin.js')
    const { skins: freshSkins } = await import('@/skins/registry.js')
    const fixtureMock = freshSkins.find(s => (s.id as string) === 'test-fixture')
    expect(fixtureMock).toBeDefined()
    if (fixtureMock == null) return
    let rejectLoad!: (e: Error) => void
    vi.mocked(fixtureMock.loadStyles).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectLoad = reject
        })
    )
    localStorage.clear()
    const { switchSkin } = freshUseSkin()
    const aPromise = switchSkin('test-fixture')
    const bPromise = switchSkin('test-fixture')
    rejectLoad(new Error('CSS load failed'))
    const [aResult, bResult] = await Promise.all([aPromise, bPromise])
    expect(aResult).toBe(false)
    expect(bResult).toBe(false)
  })

  it('should reject invalid targets queued behind a successful switch', async () => {
    localStorage.clear()
    // A cold module is required; static imports retain the singleton's loaded CSS cache.
    vi.resetModules()
    const { useSkin: freshUseSkin } = await import('@/shared/composables/useSkin.js')
    const { skins: freshSkins } = await import('@/skins/registry.js')
    const modernMock = freshSkins.find(s => (s.id as string) === 'modern')
    expect(modernMock).toBeDefined()
    if (modernMock == null) return
    const { promise, resolve } = Promise.withResolvers<undefined>()
    vi.mocked(modernMock.loadStyles).mockReturnValueOnce(promise)
    const { activeSkinId, switchSkin } = freshUseSkin()
    const first = switchSkin('modern')
    const second = switchSkin('nonexistent')
    const third = switchSkin('nonexistent')

    resolve(undefined)

    expect(await Promise.all([first, second, third])).toEqual([true, false, false])
    expect(activeSkinId.value).toBe('modern')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBeNull()
  })

  it.each([true, false])(
    'should share the pending skin outcome (%s) after an invalid switch',
    async succeeds => {
      localStorage.clear()
      // A cold module is required; static imports retain the singleton's loaded CSS cache.
      vi.resetModules()
      const { useSkin: freshUseSkin } = await import('@/shared/composables/useSkin.js')
      const { skins: freshSkins } = await import('@/skins/registry.js')
      const modernMock = freshSkins.find(s => (s.id as string) === 'modern')
      expect(modernMock).toBeDefined()
      if (modernMock == null) return
      const { promise, reject, resolve } = Promise.withResolvers<undefined>()
      vi.mocked(modernMock.loadStyles).mockReturnValueOnce(promise)
      const { switchSkin } = freshUseSkin()
      const first = switchSkin('nonexistent')
      const second = switchSkin('modern')
      const third = switchSkin('modern')

      await first
      if (succeeds) resolve(undefined)
      else reject(new Error('CSS load failed'))

      expect(await Promise.all([first, second, third])).toEqual([false, succeeds, succeeds])
    }
  )
})
