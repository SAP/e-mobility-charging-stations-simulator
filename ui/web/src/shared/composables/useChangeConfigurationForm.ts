import { type ConfigurationKey } from 'ui-common'
import { type DeepReadonly, reactive, readonly, ref, type Ref, watch } from 'vue'

import { useUIClient } from '@/core/index.js'
import { useLateFeedback } from '@/shared/composables/useLateFeedback.js'

/**
 * Returns per-key draft state and submission logic for changing OCPP configuration keys,
 * shared across skins so the draft seeding, mutation flow and pending tracking stay
 * single-sourced. Read-only keys are never submitted (the backend also rejects them).
 * Failures are surfaced through the `error` ref; the caller displays inline feedback.
 * Feedback that arrives after scope disposal is preserved through global toasts.
 * @param hashId - The charging station hash identifier
 * @param visibleConfigurationKeys - The reactive set of configuration keys the form operates on
 * @returns The per-key draft values, the keys with an in-flight change, the last error message,
 * and a per-key save function
 */
export function useChangeConfigurationForm (
  hashId: string,
  visibleConfigurationKeys: Readonly<Ref<ConfigurationKey[]>>
): {
  draftValues: Record<string, string>
  error: Ref<null | string>
  pending: DeepReadonly<Set<string>>
  save: (configurationKey: ConfigurationKey) => Promise<boolean>
} {
  const $uiClient = useUIClient()
  const lateFeedback = useLateFeedback()

  const pending = reactive(new Set<string>())
  const draftValues = reactive<Record<string, string>>({})
  const error = ref<null | string>(null)

  // Seed a draft entry for each new key without clobbering in-flight user input.
  watch(
    visibleConfigurationKeys,
    configurationKeys => {
      for (const configurationKey of configurationKeys) {
        if (!(configurationKey.key in draftValues)) {
          draftValues[configurationKey.key] = configurationKey.value ?? ''
        }
      }
    },
    { immediate: true }
  )

  /**
   * Submits the current draft value for a configuration key. Read-only keys are ignored,
   * and a concurrent save for the same key short-circuits.
   * @param configurationKey - The configuration key being changed
   * @returns Whether the change was accepted
   */
  async function save (configurationKey: ConfigurationKey): Promise<boolean> {
    error.value = null
    if (configurationKey.readonly || pending.has(configurationKey.key)) {
      return false
    }
    pending.add(configurationKey.key)
    try {
      await $uiClient.changeConfiguration(
        hashId,
        configurationKey.key,
        draftValues[configurationKey.key] ?? ''
      )
      // The reboot notice is driven by the key's `reboot` metadata flag, not the runtime
      // ConfigurationStatus: the worker broadcast-channel response collapses ACCEPTED and
      // REBOOT_REQUIRED into a single boolean success, so the actual status is not observable here.
      lateFeedback.success(
        configurationKey.reboot === true
          ? `Configuration key '${configurationKey.key}' set, reboot required to take effect`
          : `Configuration key '${configurationKey.key}' successfully set`
      )
      return true
    } catch (submitError: unknown) {
      console.error(`Error at setting configuration key '${configurationKey.key}':`, submitError)
      error.value = `Error at setting configuration key '${configurationKey.key}'`
      lateFeedback.error(error.value)
      return false
    } finally {
      pending.delete(configurationKey.key)
    }
  }

  return {
    draftValues,
    error,
    pending: readonly(pending),
    save,
  }
}
