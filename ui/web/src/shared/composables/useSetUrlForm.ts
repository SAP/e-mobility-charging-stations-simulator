import { type MaybeRefOrGetter, readonly, ref, type Ref, toValue } from 'vue'

import { useUIClient } from '@/core/index.js'
import { useLateFeedback } from '@/shared/composables/useLateFeedback.js'

/**
 * Stored credentials used to omit unchanged fields from URL updates.
 */
export interface SetUrlFormBaseCredentials {
  supervisionPassword?: string
  supervisionUser?: string
}

export interface SetUrlFormState {
  supervisionPassword: string
  supervisionUrl: string
  supervisionUser: string
}

/**
 * Returns form state and submission logic for setting the supervision URL.
 * @param hashId - The charging station hash identifier
 * @param chargingStationId - The charging station display identifier
 * @param baseCredentials - Stored credentials. Without a base, empty fields
 * explicitly clear the stored values.
 * @returns Form state and submit/reset functions
 */
export function useSetUrlForm (
  hashId: string,
  chargingStationId: string,
  baseCredentials?: MaybeRefOrGetter<SetUrlFormBaseCredentials | undefined>
): {
  chargingStationId: string
  error: Ref<null | string>
  formState: Ref<SetUrlFormState>
  pending: Readonly<Ref<boolean>>
  resetForm: () => void
  submitForm: () => Promise<boolean>
} {
  const $uiClient = useUIClient()
  const lateFeedback = useLateFeedback()

  const formState = ref<SetUrlFormState>(makeInitialState())
  const pending = ref(false)
  const error = ref<null | string>(null)

  /** Resets form state to initial defaults. */
  function resetForm (): void {
    formState.value = makeInitialState()
  }

  /**
   * Omit unchanged credentials to avoid rewriting inherited values. Without a
   * base value, an empty field explicitly clears the stored credential.
   * @param field - Credential field being submitted.
   * @param value - Value currently held by the form.
   * @returns The value to send, `undefined` when it equals the station base.
   */
  function credentialToSubmit (
    field: keyof SetUrlFormBaseCredentials,
    value: string
  ): string | undefined {
    const base = toValue(baseCredentials)?.[field]
    return base != null && base === value ? undefined : value
  }

  /**
   * Validates and submits the supervision URL update.
   * @returns Whether the submission was successful
   */
  async function submitForm (): Promise<boolean> {
    error.value = null
    if (pending.value) return false
    if (formState.value.supervisionUrl.length === 0) {
      error.value = 'Supervision url is required'
      return false
    }
    const supervisionUser = credentialToSubmit('supervisionUser', formState.value.supervisionUser)
    if (supervisionUser?.includes(':') === true) {
      error.value = 'Supervision username must not contain ":"'
      return false
    }
    pending.value = true
    try {
      await $uiClient.setSupervisionUrl(
        hashId,
        formState.value.supervisionUrl,
        supervisionUser,
        credentialToSubmit('supervisionPassword', formState.value.supervisionPassword)
      )
      // The draft is preserved on purpose: callers reset it only once the whole
      // flow (save + reconnect) has succeeded, so a partial failure can be retried.
      return true
    } catch (submitError: unknown) {
      console.error('Error at setting supervision url:', submitError)
      error.value = 'Error at setting supervision url'
      lateFeedback.error(error.value)
      return false
    } finally {
      pending.value = false
    }
  }

  return {
    chargingStationId,
    error,
    formState,
    pending: readonly(pending),
    resetForm,
    submitForm,
  }
}

/**
 * Returns a fresh copy of the default form state.
 * Using a factory avoids sharing mutable state between initialization and reset.
 * @returns A new {@link SetUrlFormState} with all fields set to their defaults.
 */
function makeInitialState (): SetUrlFormState {
  return {
    supervisionPassword: '',
    supervisionUrl: '',
    supervisionUser: '',
  }
}
