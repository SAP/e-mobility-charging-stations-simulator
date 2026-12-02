import { convertToInt, type OCPPVersion } from 'ui-common'
import { type MaybeRef, readonly, ref, type Ref, toValue } from 'vue'

import { useUIClient } from '@/core/index.js'
import { useLateFeedback } from '@/shared/composables/useLateFeedback.js'
import { nonEmptyStringOrUndefined } from '@/shared/utils/index.js'

export interface StartTxFormConfig {
  connectorId: string
  evseId?: MaybeRef<number | undefined>
  hashId: string
  ocppVersion?: MaybeRef<OCPPVersion | undefined>
  options?: {
    onCleanup?: () => void
    onError?: (error: unknown, step?: 'authorize' | 'startTransaction') => void
  }
}

export interface StartTxFormState {
  authorizeIdTag: boolean
  idTag: string
}

/**
 * Returns form state and submission logic for starting a transaction.
 * @param config - Configuration for the start transaction form
 * @returns Form state and submit/reset functions
 */
export function useStartTxForm (config: StartTxFormConfig): {
  formState: Ref<StartTxFormState>
  pending: Readonly<Ref<boolean>>
  resetForm: () => void
  submitForm: () => Promise<boolean>
} {
  const { connectorId, evseId, hashId, ocppVersion, options } = config
  const $uiClient = useUIClient()
  const lateFeedback = useLateFeedback()

  const formState = ref<StartTxFormState>({
    authorizeIdTag: true,
    idTag: '',
  })

  const pending = ref(false)

  /** Resets form state to initial defaults. */
  function resetForm (): void {
    formState.value = {
      authorizeIdTag: true,
      idTag: '',
    }
  }

  /**
   * Submits the start transaction request, optionally authorizing first.
   * @returns `true` on success, `false` on error
   */
  async function submitForm (): Promise<boolean> {
    if (pending.value) return false
    pending.value = true
    try {
      const idTag = nonEmptyStringOrUndefined(formState.value.idTag)

      if (formState.value.authorizeIdTag) {
        if (idTag == null) {
          options?.onError?.('Please provide an RFID tag to authorize')
          return false
        }
        try {
          await $uiClient.authorize(hashId, idTag, toValue(ocppVersion))
        } catch (error: unknown) {
          console.error('Error at authorizing RFID tag:', error)
          lateFeedback.error('Error at authorizing RFID tag')
          options?.onError?.(error, 'authorize')
          options?.onCleanup?.()
          return false
        }
      }

      try {
        await $uiClient.startTransaction(hashId, {
          connectorId: convertToInt(connectorId),
          evseId: toValue(evseId),
          idTag,
          ocppVersion: toValue(ocppVersion),
        })
        return true
      } catch (error: unknown) {
        console.error('Error at starting transaction:', error)
        lateFeedback.error('Error at starting transaction')
        options?.onError?.(error, 'startTransaction')
        return false
      } finally {
        options?.onCleanup?.()
      }
    } finally {
      pending.value = false
    }
  }

  return {
    formState,
    pending: readonly(pending),
    resetForm,
    submitForm,
  }
}
