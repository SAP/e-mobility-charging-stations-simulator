/**
 * @file Tests for useFormAriaInvalid composable
 * @description Verifies aria-invalid syncing for fields inside a form.
 */
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref, type Ref } from 'vue'

import { useFormAriaInvalid } from '@/shared/composables/useFormAriaInvalid.js'

/**
 * Mounts a form holding an input, a select and a textarea with the composable attached.
 * @param formRef - Optional form ref to attach the composable to
 * @returns The mounted wrapper and the form ref
 */
function mountForm (formRef?: Ref<HTMLFormElement | null>): { el: Ref<HTMLFormElement | null>; wrapper: VueWrapper } {
  const el = formRef ?? ref<HTMLFormElement | null>(null)
  const TestForm = defineComponent({
    setup: () => {
      useFormAriaInvalid(el)
      return () =>
        h(
          'form',
          { ref: el },
          [
            h('input', { id: 'f-text', type: 'text' }),
            h('select', { id: 'f-select' }),
            h('textarea', { id: 'f-area' }),
          ]
        )
    },
  })
  return { el, wrapper: mount(TestForm) }
}

describe('useFormAriaInvalid', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should set aria-invalid="false" on every field on mount', () => {
    const { wrapper } = mountForm()
    for (const el of wrapper.findAll('input, select, textarea')) {
      expect(el.element.getAttribute('aria-invalid')).toBe('false')
    }
  })

  it('should sync aria-invalid="true" when a field matches :user-invalid on blur', () => {
    const { wrapper } = mountForm()
    const input = wrapper.find('input#f-text').element
    const originalMatches = input.matches.bind(input)
    vi.spyOn(input, 'matches').mockImplementation(selector =>
      selector === ':user-invalid' ? true : originalMatches(selector)
    )
    input.dispatchEvent(new Event('blur'))
    expect(input.getAttribute('aria-invalid')).toBe('true')
  })

  it('should sync aria-invalid="false" when a field no longer matches :user-invalid on input', () => {
    const { wrapper } = mountForm()
    const input = wrapper.find('input#f-text').element
    const originalMatches = input.matches.bind(input)
    const spy = vi
      .spyOn(input, 'matches')
      .mockImplementation(selector => (selector === ':user-invalid' ? true : originalMatches(selector)))
    input.dispatchEvent(new Event('blur'))
    expect(input.getAttribute('aria-invalid')).toBe('true')
    spy.mockImplementation(selector => (selector === ':user-invalid' ? false : originalMatches(selector)))
    input.dispatchEvent(new Event('input'))
    expect(input.getAttribute('aria-invalid')).toBe('false')
  })
})
