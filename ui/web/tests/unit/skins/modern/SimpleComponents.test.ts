/**
 * @file Tests for modern presentational primitives
 * @description Unit tests for ActionButton, StatePill, Modal, and ConfirmDialog components.
 */
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

import ActionButton from '@/skins/modern/components/ActionButton.vue'
import ConfirmDialog from '@/skins/modern/components/ConfirmDialog.vue'
import Modal from '@/skins/modern/components/ModernModal.vue'
import StatePill from '@/skins/modern/components/StatePill.vue'

/**
 * Returns a required button as HTMLButtonElement — throws on no match.
 * @param selector CSS selector
 * @returns matched button
 */
function queryButton (selector: string): HTMLButtonElement {
  const el = document.body.querySelector<HTMLButtonElement>(selector)
  if (el == null) throw new Error(`Selector not found: ${selector}`)
  return el
}

/**
 * Returns a required element as HTMLElement — throws on no match.
 * @param selector CSS selector
 * @returns matched element
 */
function queryElement (selector: string): HTMLElement {
  const el = document.body.querySelector<HTMLElement>(selector)
  if (el == null) throw new Error(`Selector not found: ${selector}`)
  return el
}

describe('SimpleComponents', () => {
  describe('ActionButton', () => {
    it('should render slot content', () => {
      const wrapper = mount(ActionButton, { slots: { default: 'Go' } })
      expect(wrapper.text()).toContain('Go')
    })

    it('should emit click when clicked', async () => {
      const wrapper = mount(ActionButton)
      await wrapper.trigger('click')
      expect(wrapper.emitted('click')).toHaveLength(1)
    })

    it('should apply primary variant class', () => {
      const wrapper = mount(ActionButton, { props: { variant: 'primary' } })
      expect(wrapper.classes()).toContain('modern-btn--primary')
    })

    it('should apply danger variant class', () => {
      const wrapper = mount(ActionButton, { props: { variant: 'danger' } })
      expect(wrapper.classes()).toContain('modern-btn--danger')
    })

    it('should apply ghost variant class', () => {
      const wrapper = mount(ActionButton, { props: { variant: 'ghost' } })
      expect(wrapper.classes()).toContain('modern-btn--ghost')
    })

    it('should apply chip variant class', () => {
      const wrapper = mount(ActionButton, { props: { variant: 'chip' } })
      expect(wrapper.classes()).toContain('modern-btn--chip')
    })

    it('should apply icon modifier class when icon prop is true', () => {
      const wrapper = mount(ActionButton, { props: { icon: true } })
      expect(wrapper.classes()).toContain('modern-btn--icon')
    })

    it('should disable button when pending', () => {
      const wrapper = mount(ActionButton, { props: { pending: true } })
      const el = wrapper.element as HTMLButtonElement
      expect(el.disabled).toBe(true)
      expect(el.getAttribute('aria-busy')).toBe('true')
      expect(wrapper.find('.modern-btn__spinner').exists()).toBe(true)
    })

    it('should disable button when disabled prop is true', () => {
      const wrapper = mount(ActionButton, { props: { disabled: true } })
      const el = wrapper.element as HTMLButtonElement
      expect(el.disabled).toBe(true)
    })

    it('should apply the title attribute when provided', () => {
      const wrapper = mount(ActionButton, { props: { title: 'tip' } })
      expect(wrapper.attributes('title')).toBe('tip')
    })
  })

  describe('StatePill', () => {
    it.each([['ok'], ['warn'], ['err'], ['idle']] as const)(
      'should apply modern-pill--%s variant class',
      variant => {
        const wrapper = mount(StatePill, { props: { variant }, slots: { default: variant } })
        expect(wrapper.classes()).toContain(`modern-pill--${variant}`)
        expect(wrapper.text()).toBe(variant)
      }
    )
  })

  describe('Modal', () => {
    // jsdom does not implement HTMLDialogElement.showModal()/close(). Emulate the
    // browser so the dialog becomes `open` (focusable) and the native events fire —
    // this is what a real browser does when the native modal opens.
    const originalShowModal = (HTMLDialogElement.prototype as { showModal?: unknown }).showModal
    const originalClose = (HTMLDialogElement.prototype as { close?: unknown }).close
    let mockClose: ReturnType<typeof vi.fn>
    beforeEach(() => {
      ;(HTMLDialogElement.prototype as { showModal: () => void }).showModal = function showModal (
        this: HTMLDialogElement
      ) {
        this.setAttribute('open', '')
      }
      mockClose = vi.fn(function close (this: HTMLDialogElement) {
        this.removeAttribute('open')
        this.dispatchEvent(new CloseEvent('close'))
      })
      ;(HTMLDialogElement.prototype as { close: () => void }).close = mockClose as () => void
    })

    afterEach(() => {
      ;(HTMLDialogElement.prototype as { showModal?: unknown }).showModal = originalShowModal
      ;(HTMLDialogElement.prototype as { close?: unknown }).close = originalClose
      document.body.style.overflow = ''
      document.body.innerHTML = ''
    })

    /**
     * @param props - Optional props to override defaults
     * @param props.closeOnBackdrop - Whether clicking the backdrop closes the modal
     * @param props.title - Modal title text
     * @returns Mounted component wrapper
     */
    function mountModal (props: { closeOnBackdrop?: boolean; title?: string } = {}) {
      return mount(Modal, {
        attachTo: document.body,
        props: { title: 'Hello', ...props },
        slots: {
          default: '<input data-testid="first" /><button data-testid="second">x</button>',
          footer: '<span>F</span>',
        },
      })
    }

    it('should render the title and slot content', async () => {
      const wrapper = mountModal()
      await nextTick()
      expect(document.body.textContent).toContain('Hello')
      expect(document.body.querySelector('[data-testid="first"]')).not.toBeNull()
      expect(document.body.querySelector('[data-testid="second"]')).not.toBeNull()
      wrapper.unmount()
    })

    it('should render the footer slot when provided', async () => {
      const wrapper = mountModal()
      await nextTick()
      expect(document.body.querySelector('.modern-modal__foot')).not.toBeNull()
      wrapper.unmount()
    })

    it('should use a native <dialog> with aria-labelledby', async () => {
      const wrapper = mountModal()
      await nextTick()
      const dialog = document.body.querySelector('dialog.modern-modal')
      expect(dialog).not.toBeNull()
      expect(dialog?.getAttribute('aria-labelledby')).toBeTruthy()
      expect(dialog?.getAttribute('aria-modal')).toBeNull()
      expect(dialog?.getAttribute('data-modal-close')).toBeNull()
      wrapper.unmount()
    })

    it('should map closeOnBackdrop to closedby="any" by default', async () => {
      const wrapper = mountModal()
      await nextTick()
      const dialog = document.body.querySelector('dialog.modern-modal')
      expect(dialog?.getAttribute('closedby')).toBe('any')
      wrapper.unmount()
    })

    it('should map closeOnBackdrop=false to closedby="closerequest"', async () => {
      const wrapper = mountModal({ closeOnBackdrop: false })
      await nextTick()
      const dialog = document.body.querySelector('dialog.modern-modal')
      expect(dialog?.getAttribute('closedby')).toBe('closerequest')
      wrapper.unmount()
    })

    it('should emit close when the close button is clicked', async () => {
      const wrapper = mountModal()
      await nextTick()
      queryButton('.modern-modal__close').click()
      expect(wrapper.emitted('close')).toHaveLength(1)
      wrapper.unmount()
    })

    it('should emit close on the native close event (Esc, light dismiss, close button)', async () => {
      const wrapper = mountModal()
      await nextTick()
      const dialog = queryElement('.modern-modal')
      dialog.dispatchEvent(new Event('close'))
      expect(wrapper.emitted('close')).toHaveLength(1)
      wrapper.unmount()
    })

    it('should initial-focus the first non-close focusable', async () => {
      const wrapper = mountModal()
      await nextTick()
      const first = document.body.querySelector<HTMLElement>('[data-testid="first"]')
      expect(document.activeElement).toBe(first)
      wrapper.unmount()
    })

    it('should fall back to the dialog element when there is nothing to focus', async () => {
      const wrapper = mount(Modal, {
        attachTo: document.body,
        props: { title: 'Empty' },
        slots: {
          default: '<span>no focusables here</span>',
        },
      })
      await nextTick()
      // The mock above emulates showModal by setting the open attribute; assert focus lands on the dialog
      const dialog = queryElement('.modern-modal')
      expect(document.activeElement === dialog).toBe(true)
      wrapper.unmount()
    })

    it('should lock body scrolling while open and restore it on unmount', async () => {
      const wrapper = mountModal()
      await nextTick()
      expect(document.body.style.overflow).toBe('hidden')
      wrapper.unmount()
      expect(document.body.style.overflow).toBe('')
    })

    it('should restore the pre-existing body overflow on unmount', async () => {
      document.body.style.overflow = 'auto'
      const wrapper = mountModal()
      await nextTick()
      expect(document.body.style.overflow).toBe('hidden')
      wrapper.unmount()
      expect(document.body.style.overflow).toBe('auto')
      document.body.style.overflow = ''
    })

    it('should close the native dialog on unmount without emitting close', async () => {
      const wrapper = mountModal()
      await nextTick()
      wrapper.unmount()
      expect(mockClose).toHaveBeenCalledTimes(1)
      expect(wrapper.emitted('close')).toBeUndefined()
    })
  })

  describe('ConfirmDialog', () => {
    afterEach(() => {
      document.body.innerHTML = ''
    })

    it('should render title and message', async () => {
      const wrapper = mount(ConfirmDialog, {
        attachTo: document.body,
        props: { message: 'Are you sure?', title: 'Delete?' },
      })
      await nextTick()
      expect(document.body.textContent).toContain('Delete?')
      expect(document.body.textContent).toContain('Are you sure?')
      wrapper.unmount()
    })

    it('should use default cancel/confirm labels', async () => {
      const wrapper = mount(ConfirmDialog, {
        attachTo: document.body,
        props: { message: 'msg', title: 't' },
      })
      await nextTick()
      expect(document.body.textContent).toContain('Cancel')
      expect(document.body.textContent).toContain('Confirm')
      wrapper.unmount()
    })

    it('should respect custom labels', async () => {
      const wrapper = mount(ConfirmDialog, {
        attachTo: document.body,
        props: {
          cancelLabel: 'No',
          confirmLabel: 'Yes',
          message: 'msg',
          title: 't',
        },
      })
      await nextTick()
      expect(document.body.textContent).toContain('No')
      expect(document.body.textContent).toContain('Yes')
      wrapper.unmount()
    })

    it('should emit cancel when the cancel button is clicked', async () => {
      const wrapper = mount(ConfirmDialog, {
        attachTo: document.body,
        props: { message: 'msg', title: 't' },
      })
      await nextTick()
      const buttons = document.body.querySelectorAll<HTMLButtonElement>(
        '.modern-modal__foot button'
      )
      buttons[0].click()
      expect(wrapper.emitted('cancel')).toHaveLength(1)
      wrapper.unmount()
    })

    it('should emit confirm when the confirm button is clicked', async () => {
      const wrapper = mount(ConfirmDialog, {
        attachTo: document.body,
        props: { message: 'msg', title: 't' },
      })
      await nextTick()
      const buttons = document.body.querySelectorAll<HTMLButtonElement>(
        '.modern-modal__foot button'
      )
      buttons[1].click()
      expect(wrapper.emitted('confirm')).toHaveLength(1)
      wrapper.unmount()
    })

    it('should emit cancel when the modal emits close', async () => {
      const wrapper = mount(ConfirmDialog, {
        attachTo: document.body,
        props: { message: 'msg', title: 't' },
      })
      await nextTick()
      queryButton('.modern-modal__close').click()
      expect(wrapper.emitted('cancel')).toHaveLength(1)
      wrapper.unmount()
    })

    it('should pass pending and variant props to the confirm button', async () => {
      const wrapper = mount(ConfirmDialog, {
        attachTo: document.body,
        props: {
          confirmLabel: 'Go',
          message: 'msg',
          pending: true,
          title: 't',
          variant: 'primary',
        },
      })
      await nextTick()
      const buttons = document.body.querySelectorAll<HTMLButtonElement>(
        '.modern-modal__foot button'
      )
      expect(buttons[1].disabled).toBe(true)
      expect(buttons[1].classList.contains('modern-btn--primary')).toBe(true)
      wrapper.unmount()
    })
  })
})
