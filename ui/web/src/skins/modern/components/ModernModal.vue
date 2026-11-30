<template>
  <dialog
    ref="dialogEl"
    class="modern-modal"
    :aria-labelledby="titleId"
    :closedby="closeOnBackdrop ? 'any' : 'closerequest'"
    tabindex="-1"
    @close="handleNativeClose"
  >
    <header class="modern-modal__head">
      <h2
        :id="titleId"
        class="modern-modal__title"
      >
        {{ title }}
      </h2>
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

withDefaults(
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

// Body scroll lock restored on unmount (historical behavior). The previous value
// is captured at mount so any pre-existing lock is preserved, not overwritten.
let previousOverflow = ''
// Set during teardown so the native close event fires the side effects
// (focus restoration, inert cleanup) without re-emitting `close` to the parent.
let teardown = false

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
 * primary control or first field), matching the historical behavior. The
 * browser handles the trap, inert background, Esc and focus return.
 */
function focusFirst(): void {
  const dialog = dialogEl.value
  if (dialog == null) return
  const focusables = [...dialog.querySelectorAll<HTMLElement>(focusableSelector)].filter(
    el => !el.hasAttribute('data-modal-close')
  )
  ;(focusables[0] ?? dialog).focus()
}

/**
 * Native close event handler. Emits `close` exactly once per close — except during
 * teardown, where the native close is required for focus restoration and inert
 * cleanup but the parent unmounts us for its own reason, so the emit is suppressed.
 */
function handleNativeClose (): void {
  if (teardown) return
  emit('close')
}

onMounted(() => {
  const dialog = dialogEl.value
  if (dialog == null) return
  previousOverflow = document.body.style.overflow
  document.body.style.overflow = 'hidden'
  // jsdom and non-Chromium environments may lack showModal(); call it only
  // when available so the dialog is not broken by a missing API.
  if (typeof dialog.showModal === 'function') {
    dialog.showModal()
  }
  focusFirst()
})

onBeforeUnmount(() => {
  const dialog = dialogEl.value
  if (dialog?.open === true) {
    // Native close: restores focus to the opener and removes the inert background.
    // Emit is suppressed via the teardown flag (see handleNativeClose).
    teardown = true
    dialog.close()
  }
  document.body.style.overflow = previousOverflow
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
  width: 100%;
  max-width: 560px;
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  overscroll-behavior: contain;
  animation: modern-pop var(--skin-transition);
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
