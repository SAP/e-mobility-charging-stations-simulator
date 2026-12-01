/**
 * @file useFormAriaInvalid.ts
 * @description Syncs aria-invalid with the native :user-invalid state for every field
 * inside a form, and starts every field at aria-invalid="false" so Firefox and Safari
 * do not expose an empty required field as invalid from page load. Fields are re-synced
 * after every update, because programmatic writes to the form state (e.g. after a
 * refresh) do not fire blur/input events.
 */
import { onBeforeUnmount, onMounted, onUpdated, type Ref } from 'vue'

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

  // Re-sync after reactive writes (e.g. a field reset from a watch): the
  // browser-side :user-invalid state can change without any user event firing,
  // leaving stale aria-invalid/aria-describedby behind.
  onUpdated(() => {
    const form = formRef.value
    if (form == null) return
    syncAll(form)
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
 * Lists the field's error message id in aria-describedby only while the field is
 * invalid. Other ids (e.g. hints) are preserved.
 * @param el - The field being synced
 * @param invalid - Whether the field matches :user-invalid
 */
function linkError (el: HTMLElement, invalid: boolean): void {
  const errorId = el.dataset.error
  if (!errorId) return
  const ids = (el.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter(id => id && id !== errorId)
  if (invalid) ids.push(errorId)
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '))
  else el.removeAttribute('aria-describedby')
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
 * When the field has a data-error attribute, the error message id is also added
 * to aria-describedby while invalid, and removed once valid (never listed in
 * the markup — hidden text is announced even when hidden).
 * @param el - The element being synced
 */
function syncField (el: Element): void {
  if (!el.matches(FIELD_SELECTOR)) return
  const invalid = el.matches(':user-invalid')
  el.setAttribute('aria-invalid', String(invalid))
  linkError(el as HTMLElement, invalid)
}
