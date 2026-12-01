/**
 * @file useFormAriaInvalid.ts
 * @description Syncs aria-invalid with the native :user-invalid state for every field
 * inside a form, and starts every field at aria-invalid="false" so Firefox and Safari
 * do not expose an empty required field as invalid from page load.
 */
import { onBeforeUnmount, onMounted, type Ref } from 'vue'

const FIELD_SELECTOR = 'input, select, textarea'

/**
 * Keeps aria-invalid in sync with the native :user-invalid state for every field
 * inside the given form. Listens for blur, change, input and invalid (capture, since
 * invalid does not bubble), and re-syncs the field that fired the event.
 * @param formRef - Ref to the form element whose fields should be synced
 */
export function useFormAriaInvalid (formRef: Ref<HTMLFormElement | null>): void {
  /**
   * Re-syncs the field that fired the event.
   * @param event - The blur/change/input/invalid event
   */
  function onEvent (event: Event): void {
    if (event.target instanceof Element) {
      syncField(event.target)
    }
  }

  onMounted(() => {
    const form = formRef.value
    if (form == null) return
    // Start every field at aria-invalid="false" (guide: aria-invalid unset leaks invalid
    // state to screen readers in Firefox and Safari).
    syncAll(form)
    form.addEventListener('blur', onEvent, true)
    form.addEventListener('change', onEvent, true)
    form.addEventListener('input', onEvent, true)
    form.addEventListener('invalid', onEvent, true)
  })

  onBeforeUnmount(() => {
    const form = formRef.value
    if (form == null) return
    form.removeEventListener('blur', onEvent, true)
    form.removeEventListener('change', onEvent, true)
    form.removeEventListener('input', onEvent, true)
    form.removeEventListener('invalid', onEvent, true)
  })
}

/**
 * Walks all fields inside the form and syncs their aria-invalid attributes.
 * @param form - The form element holding the fields
 */
function syncAll (form: HTMLFormElement): void {
  for (const el of form.querySelectorAll(FIELD_SELECTOR)) {
    syncField(el)
  }
}

/**
 * Sets aria-invalid for a single field based on whether it matches :user-invalid.
 * @param el - The element being synced
 */
function syncField (el: Element): void {
  if (!el.matches(FIELD_SELECTOR)) return
  el.setAttribute('aria-invalid', String(el.matches(':user-invalid')))
}
