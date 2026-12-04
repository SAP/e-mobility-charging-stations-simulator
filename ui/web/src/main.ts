import type {
  ChargingStationData,
  ConfigurationData,
  UIServerConfigurationSection,
} from 'ui-common'

import { configurationSchema } from 'ui-common'
import { type App as AppType, type Component, createApp, shallowRef } from 'vue'
import { useToast } from 'vue-toast-notification'

import App from '@/App.vue'
import {
  chargingStationsKey,
  configurationKey,
  DEFAULT_SKIN,
  DEFAULT_THEME,
  getFromLocalStorage,
  isDev,
  LEGACY_UI_SERVER_CONFIG_KEY,
  setToLocalStorage,
  SKIN_STORAGE_KEY,
  templatesKey,
  THEME_STORAGE_KEY,
  UI_SERVER_CONFIGURATION_INDEX_KEY,
  UIClient,
  uiClientKey,
} from '@/core/index.js'
import { router } from '@/router/index.js'
import { notifyAfterModals } from '@/shared/composables/useLateFeedback.js'
import { useSkin } from '@/shared/composables/useSkin.js'
import { useTheme } from '@/shared/composables/useTheme.js'
import { isRegisteredSkin } from '@/skins/registry.js'

import 'vue-toast-notification/dist/theme-bootstrap.css'

import './assets/themes/base.css'
import './assets/themes/catppuccin-latte.css'
import './assets/themes/dracula.css'
import './assets/themes/gruvbox-dark.css'
import './assets/themes/rose-pine.css'
import './assets/themes/sap-horizon.css'
import './assets/themes/teal-dark.css'
import './assets/themes/teal-light.css'
import './assets/themes/tokyo-night-storm.css'

// Tracks whether the skin warning has already been emitted this bootstrap — both
// config and storage can carry an unregistered value.
let skinWarningEmitted = false

/**
 * Warns once per bootstrap about a skin that is not registered, naming the value.
 * @param skinId - The unknown or removed skin value
 */
const warnSkinRemovedOrUnknown = (skinId: string): void => {
  if (skinWarningEmitted) return
  skinWarningEmitted = true
  if (skinId === 'classic') {
    console.warn(`[main] The 'classic' skin was removed; falling back to '${DEFAULT_SKIN}'`)
  } else {
    console.warn(`[main] Skin '${skinId}' is not registered; falling back to '${DEFAULT_SKIN}'`)
  }
}

const initializeApp = async (app: AppType, config: ConfigurationData): Promise<void> => {
  app.config.errorHandler = (error, instance, info) => {
    console.error('Error:', error)
    if (isDev()) {
      console.info('Vue instance:', instance)
      console.info('Error info:', info)
    }
    notifyAfterModals(useToast(), 'error', 'An unexpected error occurred. Please reload the page.')
  }

  const { switchTheme } = useTheme()
  const storedTheme = getFromLocalStorage<string>(THEME_STORAGE_KEY, config.theme ?? DEFAULT_THEME)
  switchTheme(storedTheme)

  const { switchSkin } = useSkin()
  // Normalize removed or unknown skin values stored in localStorage before bootstrapping.
  let rawStored: null | string
  try {
    rawStored = localStorage.getItem(SKIN_STORAGE_KEY)
  } catch {
    // localStorage access can throw in restricted environments — treat as absent.
    rawStored = null
  }
  let storedSkin = getFromLocalStorage<string>(SKIN_STORAGE_KEY, '')
  if (rawStored != null && (storedSkin === '' || !isRegisteredSkin(storedSkin))) {
    // The stored value is present but unparsable or not registered: heal it honestly.
    warnSkinRemovedOrUnknown(storedSkin === '' ? rawStored : storedSkin)
    setToLocalStorage<string>(SKIN_STORAGE_KEY, DEFAULT_SKIN)
    storedSkin = DEFAULT_SKIN
  }
  if (storedSkin === '' && config.skin != null) {
    setToLocalStorage<string>(SKIN_STORAGE_KEY, config.skin)
    storedSkin = config.skin
  }
  const initialSkin = storedSkin !== '' ? storedSkin : (config.skin ?? DEFAULT_SKIN)
  const switched = await switchSkin(initialSkin)
  if (!switched && initialSkin !== DEFAULT_SKIN) {
    console.warn(`[main] Failed to load skin '${initialSkin}', falling back to default`)
    setToLocalStorage<string>(SKIN_STORAGE_KEY, DEFAULT_SKIN)
    await switchSkin(DEFAULT_SKIN)
  }

  if (!Array.isArray(config.uiServer)) {
    config.uiServer = [config.uiServer]
  }
  const configuration = shallowRef(config)
  const templates = shallowRef<string[]>([])
  const chargingStations = shallowRef<ChargingStationData[]>([])
  try {
    const legacyIndex = localStorage.getItem(LEGACY_UI_SERVER_CONFIG_KEY)
    if (legacyIndex != null && localStorage.getItem(UI_SERVER_CONFIGURATION_INDEX_KEY) == null) {
      localStorage.setItem(UI_SERVER_CONFIGURATION_INDEX_KEY, legacyIndex)
      localStorage.removeItem(LEGACY_UI_SERVER_CONFIG_KEY)
    }
  } catch {
    // localStorage access can throw in restricted environments
  }
  if (
    getFromLocalStorage<number | undefined>(UI_SERVER_CONFIGURATION_INDEX_KEY, undefined) == null ||
    getFromLocalStorage(UI_SERVER_CONFIGURATION_INDEX_KEY, 0) >
      (configuration.value.uiServer as UIServerConfigurationSection[]).length - 1
  ) {
    setToLocalStorage(UI_SERVER_CONFIGURATION_INDEX_KEY, 0)
  }
  const uiClient = UIClient.getInstance(
    (configuration.value.uiServer as UIServerConfigurationSection[])[
      getFromLocalStorage(UI_SERVER_CONFIGURATION_INDEX_KEY, 0)
    ]
  )
  app.provide(configurationKey, configuration)
  app.provide(chargingStationsKey, chargingStations)
  app.provide(templatesKey, templates)
  app.provide(uiClientKey, uiClient)
  app.use(router).mount('#app')
}

/**
 * Normalizes removed skin values in the parsed config before validation.
 * The classic skin was removed; rewrite it to the default skin with a warning.
 * Any other value is left unchanged so schema validation reports it as-is.
 * @param rawConfig - The parsed JSON config
 * @returns The config with the legacy skin value rewritten
 */
const normalizeLegacySkin = (rawConfig: unknown): unknown => {
  if (rawConfig == null || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return rawConfig
  }
  const config = rawConfig as Record<string, unknown>
  if (config.skin !== 'classic') return rawConfig
  warnSkinRemovedOrUnknown('classic')
  return { ...config, skin: DEFAULT_SKIN }
}

const bootstrap = async (): Promise<void> => {
  const app = createApp(App as Component)
  let response: Response
  try {
    response = await fetch('/config.json')
  } catch (error: unknown) {
    console.error('Error at fetching app configuration:', error)
    const errorPre = document.createElement('pre')
    errorPre.className = 'config-error'
    errorPre.textContent = 'Failed to load configuration. Check that config.json is accessible.'
    document.body.replaceChildren(errorPre)
    return
  }
  if (!response.ok) {
    console.error('Failed to fetch app configuration')
    return
  }
  let config: ConfigurationData
  try {
    const rawConfig: unknown = await response.json()
    const parseResult = configurationSchema.safeParse(normalizeLegacySkin(rawConfig))
    if (!parseResult.success) {
      const msgs = parseResult.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('\n')
      const errorPre = document.createElement('pre')
      errorPre.className = 'config-error'
      errorPre.textContent = `Configuration error in config.json:\n${msgs}`
      document.body.replaceChildren(errorPre)
      return
    }
    config = parseResult.data
  } catch (error: unknown) {
    console.error('Error at deserializing JSON app configuration:', error)
    return
  }
  try {
    await initializeApp(app, config)
  } catch (error: unknown) {
    console.error('Error at initializing app:', error)
  }
}

try {
  await bootstrap()
} catch (error: unknown) {
  console.error(error)
}
