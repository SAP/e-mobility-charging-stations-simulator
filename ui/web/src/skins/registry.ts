/**
 * Skin registry.
 *
 * Single source of truth for available skins.
 * Each skin carries metadata and a lazy CSS loader for code splitting.
 *
 * Convention: Skin CSS should scope structural rules to `html[data-skin='<id>']` or use
 * component-scoped class prefixes (e.g. `.modern-*`) to prevent style bleeding.
 */

import type { Component } from 'vue'

import { type SKIN_IDS } from 'ui-common'

export interface SkinDefinition {
  /** Unique identifier used in localStorage and config.json. */
  readonly id: (typeof SKIN_IDS)[number]
  /** Display label shown in the UI switcher. */
  readonly label: string
  /** Lazy-loads the skin's root layout component. */
  readonly loadLayout: () => Promise<{ default: Component }>
  /** Lazy-loads the skin's structural CSS file. */
  readonly loadStyles: () => Promise<unknown>
}

export const skins: readonly SkinDefinition[] = [
  {
    id: 'modern',
    label: 'Modern',
    loadLayout: () => import('@/skins/modern/ModernLayout.vue'),
    loadStyles: () => import('@/skins/modern/modern.css'),
  },
] as const

/**
 * Checks whether the skin id is registered.
 * @param id - The skin id to check
 * @returns Whether the id is a registered skin identifier
 */
export const isRegisteredSkin = (id: string): id is (typeof SKIN_IDS)[number] =>
  skins.some(s => s.id === id)
