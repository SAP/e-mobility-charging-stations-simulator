import { extractErrorMessage, type SKIN_IDS } from 'ui-common'
import { readonly, ref, type Ref } from 'vue'

import {
  DEFAULT_SKIN,
  getFromLocalStorage,
  setToLocalStorage,
  SKIN_ERROR_RELOAD_COUNT_KEY,
  SKIN_STORAGE_KEY,
} from '@/core/index.js'
import { validateTokenContract } from '@/shared/tokens/contract.js'
// Intentional: registry.ts is pure metadata plus the shared isRegisteredSkin predicate
// (a dependency, not a runtime coupling).
import { isRegisteredSkin, type SkinDefinition, skins } from '@/skins/registry.js'

type SkinName = (typeof SKIN_IDS)[number]

/**
 * Singleton state — shared across all useSkin() consumers (global skin config).
 */
const activeSkinId: Ref<SkinName> = ref(
  (() => {
    const stored = getFromLocalStorage<string>(SKIN_STORAGE_KEY, DEFAULT_SKIN)
    return isRegisteredSkin(stored) ? stored : DEFAULT_SKIN
  })()
)
// Sets data-skin on document root for CSS scoping (used by modern skin) and JS/testing hooks.
if (typeof document !== 'undefined') {
  document.documentElement.setAttribute('data-skin', activeSkinId.value)
}
const loadedSkins = new Set<string>()
let switchPromise: null | Promise<boolean> = null
let switchPromiseTarget: null | string = null

/**
 * Returns the active skin id, available skins, and a function to switch skins at runtime.
 * @returns Skin state and switcher
 */
export function useSkin (): {
  activeSkinId: Readonly<Ref<SkinName>>
  availableSkins: readonly SkinDefinition[]
  switchSkin: (id: string) => Promise<boolean>
} {
  /**
   * Switches the active skin and lazy-loads its CSS if needed.
   * Uses Promise coalescing: a concurrent caller for the same target reuses the
   * honest in-flight outcome; everyone else falls through and verifies its own
   * switch (a no-op same-skin request must never inherit an unrelated in-flight
   * outcome).
   * @param skinId - The skin identifier to switch to
   * @returns `true` if the skin was successfully switched, `false` otherwise
   */
  async function switchSkin (skinId: string): Promise<boolean> {
    if (switchPromise != null) {
      const result = await switchPromise
      // Only share the in-flight outcome when it targeted this skin; sharing a
      // failure or success across a different target would lie to this caller.
      if (switchPromiseTarget === skinId) return result
    }
    switchPromiseTarget = skinId
    const promise = performSkinSwitch(skinId).finally(() => {
      // Only clear the slot when this in-flight call is still the installed one;
      // a stale callback would otherwise cancel a newer switch's slot.
      if (switchPromise === promise) switchPromise = null
    })
    switchPromise = promise
    return promise
  }

  return {
    activeSkinId: readonly(activeSkinId),
    availableSkins: skins,
    switchSkin,
  }
}

/**
 * Loads the CSS file for a skin if not already loaded.
 * @param skinId - The skin identifier to load styles for
 */
async function loadSkinStyles (skinId: string): Promise<void> {
  if (loadedSkins.has(skinId)) {
    return
  }
  const skin = skins.find(s => s.id === skinId)
  if (skin == null) {
    return
  }
  await skin.loadStyles()
  loadedSkins.add(skinId)
  validateTokenContract('useSkin', skinId)
}

/**
 * Performs the actual skin switch logic.
 * @param skinId - The skin identifier to switch to
 * @returns `true` if the skin was successfully switched, `false` otherwise
 */
async function performSkinSwitch (skinId: string): Promise<boolean> {
  const skin = skins.find(s => s.id === skinId)
  if (skin == null) {
    return false
  }
  if (skinId === activeSkinId.value) {
    // Same skin: still verify styles load; failure must degrade to `false` (mount
    // must not blow up) instead of re-throwing out of switchSkin.
    try {
      await loadSkinStyles(skinId)
      try {
        sessionStorage.removeItem(SKIN_ERROR_RELOAD_COUNT_KEY)
      } catch {
        /* sessionStorage unavailable */
      }
      return true
    } catch (error: unknown) {
      const message = extractErrorMessage(error)
      console.warn(`[useSkin] Failed to load CSS for skin '${skinId}':`, message)
      return false
    }
  }
  try {
    await loadSkinStyles(skinId)
    activeSkinId.value = skinId as SkinName
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-skin', skinId)
      document.body.style.overflow = ''
    }
    setToLocalStorage<string>(SKIN_STORAGE_KEY, skinId)
    try {
      sessionStorage.removeItem(SKIN_ERROR_RELOAD_COUNT_KEY)
    } catch {
      /* sessionStorage unavailable */
    }
    return true
  } catch (error: unknown) {
    const message = extractErrorMessage(error)
    console.warn(`[useSkin] Failed to load CSS for skin '${skinId}':`, message)
    return false
  }
}
