/**
 * @file Regression tests for native modal light-dismiss fallback
 * @description Verifies fallback dismissal, gesture boundaries, native support and cleanup.
 */
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import Modal from '@/skins/modern/components/ModernModal.vue'

const dialogPrototype = HTMLDialogElement.prototype
const originalDescriptors = {
  close: Object.getOwnPropertyDescriptor(dialogPrototype, 'close'),
  closedBy: Object.getOwnPropertyDescriptor(dialogPrototype, 'closedBy'),
  showModal: Object.getOwnPropertyDescriptor(dialogPrototype, 'showModal'),
}
const cleanups: (() => void)[] = []

/**
 * @param closeOnBackdrop - Whether outside gestures may dismiss the modal
 * @returns Mounted modal and its dialog element
 */
function mountModal (closeOnBackdrop = true) {
  const wrapper = mount(Modal, {
    attachTo: document.body,
    props: { closeOnBackdrop, title: 'Charging station' },
    slots: { default: '<input aria-label="Station name" />' },
  })
  let mounted = true
  const unmount = (): void => {
    if (!mounted) return
    mounted = false
    wrapper.unmount()
  }
  cleanups.push(unmount)
  const dialog = wrapper.element as HTMLDialogElement
  vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 200, 150))
  return { dialog, unmount, wrapper }
}

/**
 * Dispatches pointer coordinates without depending on jsdom's PointerEvent support.
 * @param target - Element receiving the event
 * @param type - Pointer event type
 * @param x - Horizontal viewport coordinate
 * @param y - Vertical viewport coordinate
 * @param pointerId - Pointer identifier
 * @param button - Button whose state changes in the event
 * @param buttons - Bitmask of buttons currently pressed
 */
function pointer (
  target: Element,
  type: string,
  x: number,
  y: number,
  pointerId = 1,
  button = 0,
  buttons = 0
): void {
  const event = new MouseEvent(type, { bubbles: true, button, buttons, clientX: x, clientY: y })
  Object.defineProperty(event, 'pointerId', { value: pointerId })
  target.dispatchEvent(event)
}

beforeEach(() => {
  Reflect.deleteProperty(dialogPrototype, 'closedBy')
  Object.defineProperty(dialogPrototype, 'showModal', {
    configurable: true,
    value: function showModal (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    },
    writable: true,
  })
  Object.defineProperty(dialogPrototype, 'close', {
    configurable: true,
    value: function close (this: HTMLDialogElement) {
      if (!this.open) return
      this.removeAttribute('open')
      this.dispatchEvent(new Event('close'))
    },
    writable: true,
  })
})

afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  cleanups.length = 0
  for (const key of ['close', 'closedBy', 'showModal'] as const) {
    const descriptor = originalDescriptors[key]
    if (descriptor == null) {
      Reflect.deleteProperty(dialogPrototype, key)
    } else {
      Object.defineProperty(dialogPrototype, key, descriptor)
    }
  }
  document.body.innerHTML = ''
})

describe('ModernModal light-dismiss fallback', () => {
  it('should close once when both press and release are outside', () => {
    const { dialog, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(false)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it.each([1, 2])('should not dismiss for pointer button %s', button => {
    // Arrange
    const { dialog, wrapper } = mountModal()

    // Act
    pointer(dialog, 'pointerdown', 50, 150, 1, button)
    pointer(dialog, 'pointerup', 50, 150, 1, button)

    // Assert
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()

    // A later primary-button gesture must still dismiss normally.
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(false)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it.each([
    { button: 1, buttons: 4 },
    { button: 2, buttons: 2 },
  ])('should ignore a chord ending with auxiliary button $button', ({ button, buttons }) => {
    // Arrange
    const { dialog, wrapper } = mountModal()

    // Act: intermediate button changes are pointermove events, not new presses.
    pointer(dialog, 'pointerdown', 50, 150, 1, 0, 1)
    pointer(dialog, 'pointermove', 50, 150, 1, button, 1 | buttons)
    pointer(dialog, 'pointermove', 50, 150, 1, 0, buttons)
    pointer(dialog, 'pointerup', 50, 150, 1, button, 0)

    // Assert
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()

    // Act: a later primary gesture must not inherit stale pointer state.
    pointer(dialog, 'pointerdown', 50, 150, 1, 0, 1)
    pointer(dialog, 'pointerup', 50, 150, 1, 0, 0)

    // Assert
    expect(dialog.open).toBe(false)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it.each([2, 4])(
    'should not dismiss on primary release while buttons %s remain pressed',
    buttons => {
      // Arrange
      const { dialog, wrapper } = mountModal()

      // Act: WebKit can report primary pointerup while another button remains down.
      pointer(dialog, 'pointerdown', 50, 150, 1, 0, 1)
      pointer(dialog, 'pointerup', 50, 150, 1, 0, buttons)

      // Assert
      expect(dialog.open).toBe(true)
      expect(wrapper.emitted('close')).toBeUndefined()

      // Act
      pointer(dialog, 'pointerdown', 50, 150, 1, 0, 1)
      pointer(dialog, 'pointerup', 50, 150, 1, 0, 0)

      // Assert
      expect(dialog.open).toBe(false)
      expect(wrapper.emitted('close')).toHaveLength(1)
    }
  )

  it.each([
    ['dialog background', 150, 150],
    ['child gap', 250, 200],
    ['padding', 101, 101],
    ['top-left border', 100, 100],
    ['bottom-right border', 300, 250],
  ] as const)('should not close for a tap on %s', (_label, x, y) => {
    const { dialog, wrapper } = mountModal()
    // The dialog itself receives gap and padding events, just as backdrop events.
    pointer(dialog, 'pointerdown', x, y)
    pointer(dialog, 'pointerup', x, y)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('should not close when interacting with content', () => {
    const { dialog, wrapper } = mountModal()
    const input = wrapper.get('input').element
    pointer(input, 'pointerdown', 150, 150)
    pointer(input, 'pointerup', 150, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('should not close when a content selection drag ends outside', () => {
    const { dialog, wrapper } = mountModal()
    pointer(wrapper.get('input').element, 'pointerdown', 150, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('should not close when an outside press is released inside', () => {
    const { dialog, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointerup', 150, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('should not close when backdrop dismissal is disabled', () => {
    const { dialog, wrapper } = mountModal(false)
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
    // Disabling light-dismiss must not interfere with native close requests.
    dialog.close()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('should honor disabling backdrop dismissal between press and release', async () => {
    const { dialog, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150)
    await wrapper.setProps({ closeOnBackdrop: false })
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('should discard an outside press after pointer cancellation', () => {
    const { dialog, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointercancel', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(false)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('should not reuse an outside press for another pointer or a later release', () => {
    const { dialog, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150, 1)
    pointer(dialog, 'pointerup', 50, 150, 2)
    pointer(dialog, 'pointerup', 50, 150, 1)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('should discard pending gestures when the native dialog closes', () => {
    const { dialog, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150)
    dialog.close()
    dialog.showModal()
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('should remove fallback listeners when unmounted', () => {
    const { dialog, unmount, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150)
    unmount()
    expect(wrapper.emitted('close')).toBeUndefined()
    // Reopen the detached element so a lingering handler would still close it.
    dialog.showModal()
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
    dialog.close()
  })

  it('should leave light-dismiss to the browser when closedBy is supported', () => {
    Object.defineProperty(dialogPrototype, 'closedBy', {
      configurable: true,
      value: 'any',
    })
    const { dialog, wrapper } = mountModal()
    pointer(dialog, 'pointerdown', 50, 150)
    pointer(dialog, 'pointerup', 50, 150)
    expect(dialog.open).toBe(true)
    expect(wrapper.emitted('close')).toBeUndefined()
    // The simulated browser closes separately; the component must emit only once.
    dialog.close()
    expect(dialog.open).toBe(false)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
