<template>
  <dialog
    ref="dialogEl"
    class="modern-modal"
    :aria-labelledby="titleId"
    :closedby="closeOnBackdrop ? 'any' : 'closerequest'"
    @close="handleNativeClose"
  >
    <header class="modern-modal__head">
      <h1
        :id="titleId"
        class="modern-modal__title"
      >
        {{ title }}
      </h1>
      <button
        type="button"
        class="modern-modal__close"
        aria-label="Close dialog"
        data-modal-close
        @click="close"
      >
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </header>
    <div class="modern-modal__body">
      <slot />
    </div>
    <footer
      v-if="$slots.footer"
      class="modern-modal__foot"
    >
      <slot name="footer" />
    </footer>
  </dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'

const props = withDefaults(
  defineProps<{
    closeOnBackdrop?: boolean
    title: string
  }>(),
  {
    closeOnBackdrop: true,
  }
)

const emit = defineEmits<{
  close: []
}>()

const dialogEl = ref<HTMLDialogElement | null>(null)
const titleId = `modern-modal-${useId()}`

// Set during teardown so the native close event fires the side effects
// (focus restoration, inert cleanup) without re-emitting `close` to the parent.
let teardown = false
let lightDismissFallback = false
let pressedOutsidePointer: null | number = null

const focusableSelector =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Closes the dialog. The native close event fires when the dialog closes (Esc,
 * light dismiss, close button, teardown) and is handled by handleNativeClose.
 * The explicit fallback covers environments without native dialog support.
 */
function close(): void {
  const dialog = dialogEl.value
  if (dialog?.open === true) {
    dialog.close()
    return
  }
  emit('close')
}

/**
 * Initial focus goes to the first non-close-button focusable (the dialog's
 * primary control or first field). The browser handles the trap, inert
 * background, Esc and focus return.
 */
function focusFirst(): void {
  const dialog = dialogEl.value
  if (dialog == null) return
  for (const el of dialog.querySelectorAll<HTMLElement>(focusableSelector)) {
    if (!el.hasAttribute('data-modal-close')) {
      el.focus()
      return
    }
  }
  dialog.querySelector<HTMLButtonElement>('[data-modal-close]')?.focus()
}

/**
 * Native close event handler. Emits `close` exactly once per close — except during
 * teardown, where the native close is required for focus restoration and inert
 * cleanup, but the parent removes the dialog for its own reason, so the emit is
 * suppressed to avoid double-notifying the parent.
 */
function handleNativeClose(): void {
  resetPointer()
  if (teardown) return
  emit('close')
}

/**
 * Records an outside press for the matching pointer release.
 * @param event - Pointer press event
 */
function handlePointerDown(event: PointerEvent): void {
  const dialog = dialogEl.value
  pressedOutsidePointer =
    event.button === 0 && dialog?.open === true && props.closeOnBackdrop && isOutside(event, dialog)
      ? event.pointerId
      : null
}

/**
 * Closes only when the same pointer's primary-button gesture starts and ends outside.
 * @param event - Pointer release event
 */
function handlePointerUp(event: PointerEvent): void {
  const pressedOutside = pressedOutsidePointer === event.pointerId
  resetPointer()
  const dialog = dialogEl.value
  // Both ends must be outside: selecting text and releasing on the backdrop
  // must not dismiss, nor should clicks on the dialog padding or child gaps.
  if (
    pressedOutside &&
    event.button === 0 &&
    event.buttons === 0 &&
    dialog?.open === true &&
    props.closeOnBackdrop &&
    isOutside(event, dialog)
  ) {
    dialog.close()
  }
}

/**
 * Tests viewport coordinates against the dialog border box.
 * @param event - Pointer event carrying viewport coordinates
 * @param dialog - Dialog whose bounds are tested
 * @returns Whether the pointer lies outside the dialog
 */
function isOutside(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

/** Clears the pending outside press after release, cancellation or close. */
function resetPointer(): void {
  pressedOutsidePointer = null
}

onMounted(() => {
  const dialog = dialogEl.value
  if (dialog == null) return
  // jsdom and environments without showModal() may lack the API; call it only
  // when available so the dialog is not broken by a missing API.
  if (typeof dialog.showModal === 'function') {
    dialog.showModal()
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      lightDismissFallback = true
      dialog.addEventListener('pointerdown', handlePointerDown)
      dialog.addEventListener('pointerup', handlePointerUp)
      dialog.addEventListener('pointercancel', resetPointer)
    }
  }
  focusFirst()
})

onBeforeUnmount(() => {
  const dialog = dialogEl.value
  resetPointer()
  if (lightDismissFallback && dialog != null) {
    dialog.removeEventListener('pointerdown', handlePointerDown)
    dialog.removeEventListener('pointerup', handlePointerUp)
    dialog.removeEventListener('pointercancel', resetPointer)
  }
  if (dialog?.open === true) {
    // Native close: restores focus to the opener and removes the inert background.
    // Emit is suppressed via the teardown flag (see handleNativeClose).
    teardown = true
    dialog.close()
  }
})
</script>

<style scoped>
.modern-modal {
  background-color: var(--skin-surface-raised);
  color: var(--color-text);
  font-family: var(--skin-font);
  border: 1px solid var(--skin-border);
  border-radius: var(--skin-radius-lg);
  box-shadow: var(--skin-shadow-modal);
  padding: 0;
  box-sizing: border-box;
  width: 100%;
  max-width: min(560px, calc(100dvw - 2rem));
  max-height: min(90dvh, calc(100dvh - 2rem));
  overflow: hidden;
  overscroll-behavior: contain;
  animation: modern-pop var(--skin-transition);
}

/* display is applied only while the dialog is open: unconditional display
   would override the browser's hidden state for a closed dialog. */
.modern-modal[open] {
  display: flex;
  flex-direction: column;
}

.modern-modal::backdrop {
  background-color: var(--skin-backdrop-color);
  overflow: hidden;
  overscroll-behavior: contain;
  animation: modern-fade-in var(--skin-transition);
}

.modern-modal__head {
  padding: var(--skin-space-4);
  border-bottom: 1px solid var(--skin-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--skin-space-3);
}

.modern-modal__title {
  margin: 0;
  font-family: var(--skin-font);
  font-size: 1.125rem;
  font-weight: 600;
  color: var(--color-text-strong);
  letter-spacing: -0.015em;
}

.modern-modal__close {
  background: transparent;
  border: none;
  color: var(--color-text-muted);
  line-height: 1;
  cursor: pointer;
  padding: var(--skin-space-1) var(--skin-space-2);
  border-radius: var(--skin-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition:
    background-color var(--skin-transition),
    color var(--skin-transition);
}

.modern-modal__close svg {
  width: 18px;
  height: 18px;
}

.modern-modal__close:hover {
  color: var(--color-text-strong);
  background-color: var(--skin-primary-ghost);
}

.modern-modal__body {
  padding: var(--skin-space-4);
  overflow: auto;
}

.modern-modal__foot {
  padding: var(--skin-space-3) var(--skin-space-4);
  border-top: 1px solid var(--skin-border);
  background-color: var(--skin-surface-sunken);
  display: flex;
  justify-content: flex-end;
  gap: var(--skin-space-2);
}

@keyframes modern-fade-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes modern-pop {
  from {
    opacity: 0;
    transform: scale(0.97) translateY(4px);
  }
  to {
    opacity: 1;
    transform: scale(1) translateY(0);
  }
}
</style>
