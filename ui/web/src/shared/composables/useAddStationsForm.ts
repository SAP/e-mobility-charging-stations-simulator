import { type DeepReadonly, readonly, ref, type Ref } from 'vue'

import { useTemplates, useUIClient } from '@/core/index.js'
import { useLateFeedback } from '@/shared/composables/useLateFeedback.js'
import { nonEmptyStringOrUndefined } from '@/shared/utils/index.js'

export interface AddStationsFormState {
  autoStart: boolean
  baseName: string
  enableStatistics: boolean
  fixedName: boolean
  numberOfStations: number
  ocppStrictCompliance: boolean
  persistentConfiguration: boolean
  supervisionPassword: string
  supervisionUrl: string
  supervisionUser: string
  template: string
}

/**
 * Returns form state and submission logic for adding charging stations.
 * @param options - Optional callbacks
 * @param options.onFinally - Called after the action completes (success or failure), before form reset
 * @returns Form state, templates, submit, and reset functions
 */
export function useAddStationsForm (options?: { onFinally?: () => void }): {
  error: Ref<null | string>
  formState: Ref<AddStationsFormState>
  pending: Readonly<Ref<boolean>>
  resetForm: () => void
  submitForm: () => Promise<boolean>
  templates: DeepReadonly<Ref<string[]>>
} {
  const $uiClient = useUIClient()
  const $templates = useTemplates()
  const lateFeedback = useLateFeedback()

  const formState = ref<AddStationsFormState>(makeInitialState())
  const pending = ref(false)
  const error = ref<null | string>(null)

  /** Resets form state to initial defaults. */
  function resetForm (): void {
    formState.value = makeInitialState()
  }

  /**
   * Submits the form to add charging stations via the UI client.
   * @returns Whether the submission was successful
   */
  async function submitForm (): Promise<boolean> {
    error.value = null
    if (formState.value.template.length === 0) {
      error.value = 'Please select a template'
      return false
    }
    if (pending.value) return false
    pending.value = true
    try {
      await $uiClient.addChargingStations(
        formState.value.template,
        formState.value.numberOfStations,
        {
          autoStart: formState.value.autoStart,
          baseName: nonEmptyStringOrUndefined(formState.value.baseName),
          enableStatistics: formState.value.enableStatistics,
          fixedName:
            nonEmptyStringOrUndefined(formState.value.baseName) != null
              ? formState.value.fixedName
              : undefined,
          ocppStrictCompliance: formState.value.ocppStrictCompliance,
          persistentConfiguration: formState.value.persistentConfiguration,
          supervisionPassword: nonEmptyStringOrUndefined(formState.value.supervisionPassword),
          supervisionUrls: nonEmptyStringOrUndefined(formState.value.supervisionUrl),
          supervisionUser: nonEmptyStringOrUndefined(formState.value.supervisionUser),
        }
      )
      options?.onFinally?.()
      resetForm()
      return true
    } catch (submitError: unknown) {
      console.error('Error at adding charging stations:', submitError)
      error.value = 'Error at adding charging stations'
      lateFeedback.error(error.value)
      return false
    } finally {
      pending.value = false
    }
  }

  return {
    error,
    formState,
    pending: readonly(pending),
    resetForm,
    submitForm,
    templates: readonly($templates),
  }
}

/**
 * Returns a fresh copy of the default form state.
 * Using a factory avoids sharing mutable state between initialization and reset.
 * @returns A new {@link AddStationsFormState} with all fields set to their defaults.
 */
function makeInitialState (): AddStationsFormState {
  return {
    autoStart: false,
    baseName: '',
    enableStatistics: false,
    fixedName: false,
    numberOfStations: 1,
    ocppStrictCompliance: true,
    persistentConfiguration: true,
    supervisionPassword: '',
    supervisionUrl: '',
    supervisionUser: '',
    template: '',
  }
}
