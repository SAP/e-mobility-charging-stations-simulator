/**
 * @file Tests for main.ts bootstrap
 * @description Verifies the legacy-skin normalization, config validation, and app bootstrap.
 */

import type * as VueModule from 'vue'

import { flushPromises } from '@vue/test-utils'
import { DEFAULT_HOST, DEFAULT_PORT } from 'ui-common'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import type * as CoreIndexModule from '@/core/index.js'

import { setToLocalStorage, SKIN_STORAGE_KEY } from '@/core/index.js'

import { toastMock } from '../setup.js'
import { createUIServerConfig } from './constants.js'
import { createModalScaffold } from './helpers.js'

const mocks = vi.hoisted(() => {
  const app = {
    config: {} as Record<string, unknown>,
    mount: vi.fn(),
    provide: vi.fn(),
    use: vi.fn(),
  }
  app.use.mockReturnValue(app)
  return {
    app,
    createApp: vi.fn(() => app),
    getInstance: vi.fn(() => ({ mockClient: true })),
    switchSkin: vi.fn(),
    switchTheme: vi.fn(),
  }
})

vi.mock('vue', async importOriginal => {
  const actual = await importOriginal<typeof VueModule>()
  return { ...actual, createApp: mocks.createApp }
})

vi.mock('@/App.vue', () => ({
  default: { name: 'AppStub' },
}))

vi.mock('@/router/index.js', () => ({
  router: { use: () => ({ mount: vi.fn() }) },
}))

vi.mock('@/shared/composables/useSkin.js', () => ({
  useSkin: () => ({
    activeSkinId: { value: 'modern' },
    switchSkin: mocks.switchSkin,
  }),
}))

vi.mock('@/shared/composables/useTheme.js', () => ({
  useTheme: () => ({
    switchTheme: mocks.switchTheme,
  }),
}))

vi.mock('@/core/index.js', async importOriginal => {
  const actual = await importOriginal<typeof CoreIndexModule>()
  return {
    ...actual,
    isDev: () => false,
    UIClient: { getInstance: mocks.getInstance },
  }
})

/** Saves the DOM body and console and restores them in afterEach. */
let originalBodyHtml: string
let warnSpy: Mock
let errorSpy: Mock

/** Imports main.ts and lets the async bootstrap settle. */
async function bootstrapApp (): Promise<void> {
  // Dynamic import is intentional: this exercises the module loading boundary.
  await import('@/main.js')
  await flushPromises()
  await vi.dynamicImportSettled()
}

/**
 * Stubs fetch to resolve with the given payload.
 * @param payload - the response body the stub should resolve with
 */
function stubFetch (payload: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ json: () => Promise.resolve(payload), ok: true })
  )
}

const modal = createModalScaffold()

/**
 * Reads the error handler installed by the bootstrap.
 * @returns The error handler installed on the bootstrap app
 */
function readErrorHandler (): VueModule.AppConfig['errorHandler'] {
  return mocks.app.config.errorHandler as VueModule.AppConfig['errorHandler']
}

describe('main bootstrap', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    mocks.createApp.mockReturnValue(mocks.app)
    mocks.app.use.mockReturnValue(mocks.app)
    mocks.switchSkin.mockResolvedValue(true)
    mocks.getInstance.mockReturnValue({ mockClient: true })
    originalBodyHtml = document.body.innerHTML
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    localStorage.clear()
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    warnSpy.mockRestore()
    errorSpy.mockRestore()
    document.body.innerHTML = originalBodyHtml
    localStorage.clear()
    sessionStorage.clear()
  })

  it('should fall back to the default skin with a warning when the classic skin is configured', async () => {
    const uiServer = createUIServerConfig({ host: DEFAULT_HOST, port: DEFAULT_PORT })
    stubFetch({ skin: 'classic', theme: 'tokyo-night-storm', uiServer })
    await bootstrapApp()

    const warnings = warnSpy.mock.calls.map(call => String(call[0]))
    const classicWarnings = warnings.filter(msg => msg.includes('classic'))
    expect(classicWarnings).toHaveLength(1)

    expect(mocks.switchSkin).toHaveBeenCalledWith('modern')

    // Dynamic import is intentional: must match the post-reset module registry.
    const { configurationKey } = await import('@/core/index.js')
    const provideCall = mocks.app.provide.mock.calls.find(([key]) => key === configurationKey)
    expect(provideCall).toBeDefined()
    const configRef = provideCall?.[1] as {
      value: { skin: string; theme: string; uiServer: { host: string; port: number }[] }
    }
    expect(configRef.value.skin).toBe('modern')
    expect(configRef.value.theme).toBe('tokyo-night-storm')
    expect(configRef.value.uiServer[0].host).toBe(DEFAULT_HOST)
    expect(configRef.value.uiServer[0].port).toBe(DEFAULT_PORT)

    expect(mocks.app.mount).toHaveBeenCalledWith('#app')
    expect(document.body.querySelector('.config-error')).toBeNull()
  })

  it('should bootstrap without warnings when the skin is omitted', async () => {
    stubFetch({ uiServer: createUIServerConfig() })
    await bootstrapApp()

    expect(warnSpy).not.toHaveBeenCalled()
    expect(mocks.app.mount).toHaveBeenCalledWith('#app')
    expect(document.body.querySelector('.config-error')).toBeNull()
  })

  it('should bootstrap without warnings when the modern skin is configured', async () => {
    stubFetch({ skin: 'modern', uiServer: createUIServerConfig() })
    await bootstrapApp()

    expect(warnSpy).not.toHaveBeenCalled()
    expect(mocks.app.mount).toHaveBeenCalledWith('#app')
  })

  it.each([[null], [42], [[]], ['modern']])(
    'should reject a non-object root (%j) with a config error',
    async root => {
      stubFetch(root)
      await bootstrapApp()

      expect(warnSpy).not.toHaveBeenCalled()
      const errorPre = document.body.querySelector('pre.config-error')
      expect(errorPre).not.toBeNull()
      expect(errorPre?.textContent).toContain('Configuration error in config.json:')
      expect(mocks.app.provide).not.toHaveBeenCalled()
      expect(mocks.app.mount).not.toHaveBeenCalled()
    }
  )

  it('should reject an unknown skin with a config error', async () => {
    stubFetch({
      skin: 'some-fictional-skin',
      theme: 'tokyo-night-storm',
      uiServer: createUIServerConfig(),
    })
    await bootstrapApp()

    const errorPre = document.body.querySelector('pre.config-error')
    expect(errorPre).not.toBeNull()
    expect(errorPre?.textContent.startsWith('Configuration error in config.json:')).toBe(true)
    expect(errorPre?.textContent).toContain('skin:')

    expect(mocks.switchTheme).not.toHaveBeenCalled()
    expect(mocks.switchSkin).not.toHaveBeenCalled()
    expect(mocks.getInstance).not.toHaveBeenCalled()
    expect(mocks.app.provide).not.toHaveBeenCalled()
    expect(mocks.app.mount).not.toHaveBeenCalled()
  })

  it('should normalize a stored legacy classic skin with a warning', async () => {
    setToLocalStorage(SKIN_STORAGE_KEY, 'classic')
    stubFetch({ skin: 'modern', theme: 'tokyo-night-storm', uiServer: createUIServerConfig() })
    await bootstrapApp()

    const warnings = warnSpy.mock.calls.map(call => String(call[0]))
    const classicWarnings = warnings.filter(msg => msg.includes('classic'))
    expect(classicWarnings).toHaveLength(1)

    expect(mocks.switchSkin).toHaveBeenCalledWith('modern')
    expect(mocks.switchSkin).not.toHaveBeenCalledWith('classic')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBe(JSON.stringify('modern'))
  })

  it('should normalize an unknown stored skin and warn once', async () => {
    setToLocalStorage(SKIN_STORAGE_KEY, 'junk-skin')
    stubFetch({ skin: 'modern', theme: 'tokyo-night-storm', uiServer: createUIServerConfig() })

    await bootstrapApp()

    expect(mocks.switchSkin).toHaveBeenCalledTimes(1)
    expect(mocks.switchSkin).toHaveBeenCalledWith('modern')
    expect(mocks.switchSkin).not.toHaveBeenCalledWith('junk-skin')

    const warnings = warnSpy.mock.calls.map(call => String(call[0]))
    const skinWarnings = warnings.filter(msg => msg.includes('junk-skin'))
    expect(skinWarnings).toHaveLength(1)

    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBe(JSON.stringify('modern'))
    expect(mocks.app.mount).toHaveBeenCalledWith('#app')
  })

  it('should heal an unknown stored skin silently when config carries classic', async () => {
    setToLocalStorage(SKIN_STORAGE_KEY, 'junk-skin')
    stubFetch({ skin: 'classic', theme: 'tokyo-night-storm', uiServer: createUIServerConfig() })

    await bootstrapApp()

    const warnings = warnSpy.mock.calls.map(call => String(call[0]))
    const skinWarnings = warnings.filter(
      msg => msg.includes('classic') || msg.includes('junk-skin')
    )
    expect(skinWarnings).toHaveLength(1)

    expect(mocks.switchSkin).toHaveBeenCalledWith('modern')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBe(JSON.stringify('modern'))
  })

  it('should still mount the app when switchSkin resolves false', async () => {
    mocks.switchSkin.mockResolvedValueOnce(false)
    const uiServer = createUIServerConfig({ host: DEFAULT_HOST, port: DEFAULT_PORT })
    stubFetch({ skin: 'modern', theme: 'tokyo-night-storm', uiServer })

    await bootstrapApp()

    expect(mocks.switchSkin).toHaveBeenCalledWith('modern')
    expect(mocks.app.mount).toHaveBeenCalledWith('#app')
  })

  it('should mount the app when localStorage access is blocked', async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('SecurityError')
    })
    try {
      stubFetch({ skin: 'modern', theme: 'tokyo-night-storm', uiServer: createUIServerConfig() })

      await bootstrapApp()

      expect(mocks.switchSkin).toHaveBeenCalledWith('modern')
      expect(mocks.app.mount).toHaveBeenCalledWith('#app')
      expect(warnSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      getItemSpy.mockRestore()
    }
  })

  it('should heal a corrupted stored skin value even when config omits skin', async () => {
    localStorage.setItem(SKIN_STORAGE_KEY, 'not-valid-json{')
    stubFetch({
      theme: 'tokyo-night-storm',
      uiServer: createUIServerConfig({ host: DEFAULT_HOST, port: DEFAULT_PORT }),
    })

    await bootstrapApp()

    const warnings = warnSpy.mock.calls.map(call => String(call[0]))
    const skinWarnings = warnings.filter(msg => msg.includes('not-valid-json{'))
    expect(skinWarnings).toHaveLength(1)
    expect(mocks.switchSkin).toHaveBeenCalledWith('modern')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBe(JSON.stringify('modern'))
    expect(mocks.app.mount).toHaveBeenCalledWith('#app')
  })

  it('should warn once when config and storage both carry the classic skin', async () => {
    setToLocalStorage(SKIN_STORAGE_KEY, 'classic')
    stubFetch({ skin: 'classic', theme: 'tokyo-night-storm', uiServer: createUIServerConfig() })
    await bootstrapApp()

    const warnings = warnSpy.mock.calls.map(call => String(call[0]))
    const classicWarnings = warnings.filter(msg => msg.includes('classic'))
    expect(classicWarnings).toHaveLength(1)

    expect(mocks.switchSkin).toHaveBeenCalledWith('modern')
    expect(localStorage.getItem(SKIN_STORAGE_KEY)).toBe(JSON.stringify('modern'))
  })
  describe('app.config.errorHandler', () => {
    beforeEach(() => {
      modal.install()
    })

    afterEach(async () => {
      for (const dialog of document.querySelectorAll('dialog')) {
        dialog.remove()
      }
      await Promise.resolve()
      modal.restore()
      vi.restoreAllMocks()
    })

    it('should notify the user when an app-level error occurs', async () => {
      delete mocks.app.config.errorHandler
      stubFetch({ uiServer: createUIServerConfig() })
      await bootstrapApp()

      const errorHandler = readErrorHandler()
      expect(errorHandler).toBeTypeOf('function')
      toastMock.error.mockClear()

      errorHandler?.(new Error('Unexpected failure'), null, 'render function')

      expect(toastMock.error).toHaveBeenCalledExactlyOnceWith(
        'An unexpected error occurred. Please reload the page.'
      )
    })

    it('should defer the notification until the modal closes', async () => {
      delete mocks.app.config.errorHandler
      stubFetch({ uiServer: createUIServerConfig() })
      await bootstrapApp()

      const errorHandler = readErrorHandler()
      toastMock.error.mockClear()

      const dialog = modal.openModal()
      errorHandler?.(new Error('Unexpected failure'), null, 'render function')
      expect(toastMock.error).not.toHaveBeenCalled()

      dialog.close()
      await Promise.resolve()

      expect(toastMock.error).toHaveBeenCalledExactlyOnceWith(
        'An unexpected error occurred. Please reload the page.'
      )
    })

    it('should deliver the notification once when the modal is removed before the close event', async () => {
      delete mocks.app.config.errorHandler
      stubFetch({ uiServer: createUIServerConfig() })
      await bootstrapApp()

      const errorHandler = readErrorHandler()
      toastMock.error.mockClear()

      const dialog = modal.openModal()
      errorHandler?.(new Error('Unexpected failure'), null, 'render function')
      expect(toastMock.error).not.toHaveBeenCalled()

      vi.spyOn(dialog, 'close').mockImplementation(() => {
        dialog.removeAttribute('open')
        modal.modalDialogs.delete(dialog)
      })
      dialog.close()
      dialog.remove()
      await Promise.resolve()

      expect(toastMock.error).toHaveBeenCalledExactlyOnceWith(
        'An unexpected error occurred. Please reload the page.'
      )
      dialog.dispatchEvent(new Event('close'))
      await Promise.resolve()
      expect(toastMock.error).toHaveBeenCalledTimes(1)
    })
  })
})
