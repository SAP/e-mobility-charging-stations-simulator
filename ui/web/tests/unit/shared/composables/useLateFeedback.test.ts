/**
 * @file Tests for feedback after a dialog scope is disposed
 * @description Verifies that late notifications stay isolated to their owning scope.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

import { useLateFeedback } from '@/shared/composables/useLateFeedback.js'

import { toastMock } from '../../../setup.js'

// Each dialog owns its own scope: disposing one must not switch another's feedback to toasts.
describe('useLateFeedback', () => {
  afterEach(() => {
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
})
