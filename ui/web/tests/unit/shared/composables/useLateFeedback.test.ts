/**
 * @file Tests for feedback after a dialog scope is disposed
 * @description Verifies literal message rendering, modal deferral, FIFO order and scope isolation.
 */
import type { EffectScope } from 'vue'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

import { useLateFeedback } from '@/shared/composables/useLateFeedback.js'

import { toastMock } from '../../../setup.js'

const dialogPrototype = HTMLDialogElement.prototype
const originalDescriptors = {
  close: Object.getOwnPropertyDescriptor(dialogPrototype, 'close'),
  showModal: Object.getOwnPropertyDescriptor(dialogPrototype, 'showModal'),
}
const modalDialogs = new Set<HTMLDialogElement>()
const documents: Document[] = [document]
const scopes: EffectScope[] = []

/**
 * Emulates the native modal selector using the dialogs actually shown modally.
 * @param ownerDocument - Document whose native modal state is queried
 */
function mockModalQuery (ownerDocument: Document): void {
  const querySelector = (selectors: string) => ownerDocument.querySelectorAll(selectors).item(0)
  vi.spyOn(ownerDocument, 'querySelector').mockImplementation((selectors: string) => {
    if (selectors === 'dialog:modal') {
      return (
        [...ownerDocument.querySelectorAll('dialog')].find(dialog => dialog.matches(':modal')) ??
        null
      )
    }
    return querySelector(selectors)
  })
}

/**
 * @param ownerDocument - Document receiving the native dialog
 * @returns Connected dialog shown with native modal semantics
 */
function openModal (ownerDocument = document): HTMLDialogElement {
  const dialog = ownerDocument.createElement('dialog')
  ownerDocument.body.append(dialog)
  dialog.showModal()
  return dialog
}

beforeEach(() => {
  const matches = Object.getOwnPropertyDescriptor(Element.prototype, 'matches')?.value as (
    this: Element,
    selectors: string
  ) => boolean
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
    this: Element,
    selectors: string
  ) {
    if (selectors === ':modal') {
      return this instanceof HTMLDialogElement && modalDialogs.has(this)
    }
    return matches.call(this, selectors)
  })
  // jsdom has no native modal state. Keep showModal(), close() and :modal aligned,
  // and dispatch the real, non-bubbling close event through the document.
  Object.defineProperty(dialogPrototype, 'showModal', {
    configurable: true,
    value: function showModal (this: HTMLDialogElement) {
      this.setAttribute('open', '')
      modalDialogs.add(this)
    },
    writable: true,
  })
  Object.defineProperty(dialogPrototype, 'close', {
    configurable: true,
    value: function close (this: HTMLDialogElement) {
      if (!this.open) return
      this.removeAttribute('open')
      modalDialogs.delete(this)
      this.dispatchEvent(new Event('close'))
    },
    writable: true,
  })
  mockModalQuery(document)
})

// Each dialog owns its own scope: disposing one must not switch another's feedback to toasts.
describe('useLateFeedback', () => {
  afterEach(async () => {
    for (const scope of scopes) scope.stop()
    scopes.length = 0
    for (const ownerDocument of documents) {
      for (const dialog of ownerDocument.querySelectorAll('dialog')) dialog.close()
      ownerDocument.body.replaceChildren()
    }
    await Promise.resolve()
    documents.splice(1)
    modalDialogs.clear()
    for (const key of ['close', 'showModal'] as const) {
      const descriptor = originalDescriptors[key]
      if (descriptor == null) {
        Reflect.deleteProperty(dialogPrototype, key)
      } else {
        Object.defineProperty(dialogPrototype, key, descriptor)
      }
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    toastMock.error.mockReset()
    toastMock.success.mockReset()
    vi.clearAllMocks()
  })

  it.each(['error', 'success'] as const)(
    'should only toast %s feedback for the disposed scope',
    method => {
      const firstScope = effectScope()
      const secondScope = effectScope()
      try {
        firstScope.run(() => {
          const first = useLateFeedback()
          secondScope.run(() => {
            const second = useLateFeedback()
            first[method]('First action')
            second[method]('Second action')
            expect(toastMock[method]).not.toHaveBeenCalled()

            firstScope.stop()
            first[method]('First action finished')
            second[method]('Second action finished')
            expect(toastMock[method]).toHaveBeenCalledExactlyOnceWith('First action finished')

            secondScope.stop()
            second[method]('Second late action finished')
            expect(toastMock[method]).toHaveBeenCalledTimes(2)
            expect(toastMock[method]).toHaveBeenLastCalledWith('Second late action finished')
          })
        })
      } finally {
        firstScope.stop()
        secondScope.stop()
      }
    }
  )

  describe.each(['error', 'success'] as const)('%s plain-text rendering', method => {
    it.each([false, true])('should preserve literal text when queued is %s', queued => {
      const message =
        method === 'error'
          ? 'Server rejected <img src=x onerror="alert(1)"> & "station" \'request\' &lt;'
          : 'Configuration key "<span>Vendor&Mode</span>" & \'custom\' &lt; changed successfully'
      const renderedMessage = document.createElement('p')
      document.body.append(renderedMessage)
      // Exercise the library's HTML sink in the DOM, including entity decoding,
      // rather than merely asserting on the encoded message passed to the API.
      toastMock[method].mockImplementation((html: string) => {
        renderedMessage.innerHTML = html
      })
      const dialog = queued ? openModal() : undefined
      const scope = effectScope()
      scopes.push(scope)
      scope.run(() => {
        const feedback = useLateFeedback()
        feedback[method](message)
        expect(renderedMessage.textContent).toBe('')
        scope.stop()
        feedback[method](message)
        if (dialog != null) {
          expect(renderedMessage.textContent).toBe('')
          dialog.close()
        }
        expect(toastMock[method]).toHaveBeenCalledTimes(1)
        expect(renderedMessage.textContent).toBe(message)
        expect(renderedMessage.childElementCount).toBe(0)
      })
    })
  })

  it('should wait for the replacement modal before announcing an earlier result once', () => {
    const firstDialog = openModal()
    const scope = effectScope()
    scopes.push(scope)
    scope.run(() => {
      const feedback = useLateFeedback()
      firstDialog.close()
      scope.stop()
      const replacementDialog = openModal()
      feedback.error('Earlier action failed')
      expect(toastMock.error).not.toHaveBeenCalled()
      replacementDialog.close()
      expect(toastMock.error).toHaveBeenCalledExactlyOnceWith('Earlier action failed')
      replacementDialog.dispatchEvent(new Event('close'))
      expect(toastMock.error).toHaveBeenCalledTimes(1)
    })
  })

  it('should keep FIFO results from independent disposed scopes until every modal closes', () => {
    // Arrange
    const firstDialog = openModal()
    const secondDialog = openModal()
    const received: string[] = []
    toastMock.error.mockImplementation((message: string) => received.push(message))
    toastMock.success.mockImplementation((message: string) => received.push(message))
    const firstScope = effectScope()
    const secondScope = effectScope()
    scopes.push(firstScope, secondScope)
    firstScope.run(() => {
      const first = useLateFeedback()
      secondScope.run(() => {
        const second = useLateFeedback()
        // Act
        first.error('Still inline')
        firstScope.stop()
        first.error('First failed')
        second.success('Second still inline')
        secondScope.stop()
        second.success('Second succeeded')
        first.success('Third succeeded')
        // Assert: results remain queued while both modals are open.
        expect(received).toEqual([])

        // Act
        firstDialog.close()
        // Assert: closing one modal does not release the queue.
        expect(received).toEqual([])

        // Act
        secondDialog.close()
        // Assert
        expect(received).toEqual(['First failed', 'Second succeeded', 'Third succeeded'])

        // Act
        secondDialog.dispatchEvent(new Event('close'))
        // Assert: a repeated close event cannot duplicate delivery.
        expect(received).toEqual(['First failed', 'Second succeeded', 'Third succeeded'])
      })
    })
  })

  it('should preserve FIFO when another result arrives before the native close event task', () => {
    const dialog = openModal()
    const scope = effectScope()
    scopes.push(scope)
    scope.run(() => {
      const feedback = useLateFeedback()
      scope.stop()
      feedback.success('First result')
      // Browsers remove modal state synchronously, then dispatch close in a task.
      vi.spyOn(dialog, 'close').mockImplementation(() => {
        dialog.removeAttribute('open')
        modalDialogs.delete(dialog)
      })
      dialog.close()
      feedback.success('Second result')
      expect(toastMock.success.mock.calls).toEqual([['First result'], ['Second result']])
      dialog.dispatchEvent(new Event('close'))
      expect(toastMock.success).toHaveBeenCalledTimes(2)
    })
  })

  it.each(['error', 'success'] as const)(
    'should deliver queued %s feedback after a modal is closed and detached',
    async method => {
      // Arrange
      const dialog = openModal()
      const scope = effectScope()
      scopes.push(scope)
      const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
      await scope.run(async () => {
        const feedback = useLateFeedback()
        scope.stop()
        feedback[method]('Result after footer dismissal')
        expect(toastMock[method]).not.toHaveBeenCalled()
        vi.spyOn(dialog, 'close').mockImplementation(() => {
          dialog.removeAttribute('open')
          modalDialogs.delete(dialog)
        })

        // Act: footer dismissal removes the node before the native close task.
        dialog.close()
        dialog.remove()
        await Promise.resolve()

        // Assert
        expect(toastMock[method]).toHaveBeenCalledExactlyOnceWith('Result after footer dismissal')
        expect(disconnect).toHaveBeenCalledTimes(1)
        dialog.dispatchEvent(new Event('close'))
        await Promise.resolve()
        expect(toastMock[method]).toHaveBeenCalledTimes(1)
      })
    }
  )

  it('should retain queued results while a replacement modal survives removal', async () => {
    // Arrange
    const firstDialog = openModal()
    const secondDialog = openModal()
    const scope = effectScope()
    scopes.push(scope)
    await scope.run(async () => {
      const feedback = useLateFeedback()
      scope.stop()
      feedback.success('First result')
      feedback.success('Second result')
      vi.spyOn(firstDialog, 'close').mockImplementation(() => {
        firstDialog.removeAttribute('open')
        modalDialogs.delete(firstDialog)
      })

      // Act
      firstDialog.close()
      firstDialog.remove()
      await Promise.resolve()

      // Assert: another modal still blocks the notifications.
      expect(toastMock.success).not.toHaveBeenCalled()

      // Act
      secondDialog.close()
      secondDialog.remove()
      await Promise.resolve()

      // Assert
      expect(toastMock.success.mock.calls).toEqual([['First result'], ['Second result']])
    })
  })

  it('should leave non-modal open dialogs unblocked', () => {
    const dialog = document.createElement('dialog')
    document.body.append(dialog)
    dialog.setAttribute('open', '')
    const scope = effectScope()
    scopes.push(scope)
    scope.run(() => {
      const feedback = useLateFeedback()
      scope.stop()
      feedback.success('Action finished')
      expect(toastMock.success).toHaveBeenCalledExactlyOnceWith('Action finished')
    })
  })

  it('should remove capture listeners after draining and start the next queue independently', () => {
    const addListener = vi.spyOn(document, 'addEventListener')
    const removeListener = vi.spyOn(document, 'removeEventListener')
    const scope = effectScope()
    scopes.push(scope)
    scope.run(() => {
      const feedback = useLateFeedback()
      scope.stop()
      const firstDialog = openModal()
      feedback.success('First result')
      feedback.success('Second result')
      firstDialog.close()
      const firstAdds = addListener.mock.calls.filter(([type]) => type === 'close')
      const firstRemovals = removeListener.mock.calls.filter(([type]) => type === 'close')
      expect(firstAdds).toHaveLength(1)
      expect(firstAdds).toEqual([['close', expect.any(Function), true]])
      expect(firstRemovals).toEqual(firstAdds)
      const secondDialog = openModal()
      feedback.success('Third result')
      expect(toastMock.success.mock.calls).toEqual([['First result'], ['Second result']])
      secondDialog.close()
      expect(toastMock.success.mock.calls).toEqual([
        ['First result'],
        ['Second result'],
        ['Third result'],
      ])
      expect(removeListener.mock.calls.filter(([type]) => type === 'close')).toEqual(
        addListener.mock.calls.filter(([type]) => type === 'close')
      )
    })
  })

  it('should keep native close queues isolated to their documents', () => {
    const firstDocument = document
    const secondDocument = document.implementation.createHTMLDocument('Other page')
    documents.push(secondDocument)
    mockModalQuery(secondDocument)
    const firstDialog = openModal(firstDocument)
    const secondDialog = openModal(secondDocument)
    const firstScope = effectScope()
    const secondScope = effectScope()
    scopes.push(firstScope, secondScope)
    firstScope.run(() => {
      const first = useLateFeedback()
      firstScope.stop()
      first.success('First page result')
      vi.stubGlobal('document', secondDocument)
      secondScope.run(() => {
        const second = useLateFeedback()
        secondScope.stop()
        second.success('Second page result')
        expect(toastMock.success).not.toHaveBeenCalled()
        firstDialog.close()
        expect(toastMock.success).toHaveBeenCalledExactlyOnceWith('First page result')
        secondDialog.close()
        expect(toastMock.success.mock.calls).toEqual([
          ['First page result'],
          ['Second page result'],
        ])
      })
    })
  })
})
