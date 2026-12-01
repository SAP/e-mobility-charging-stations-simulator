/**
 * @file Tests for useFormAriaInvalid composable
 * @description Verifies aria-invalid syncing for fields inside a form.
 */
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref, type Ref } from 'vue'

import { useFormAriaInvalid } from '@/shared/composables/useFormAriaInvalid.js'

const wrappers: VueWrapper[] = []

/**
 * Mounts a form holding an input, a select, a textarea and an error-annotated input.
 * @returns The mounted wrapper and the form ref
 */
function mountForm (): {
  el: Ref<HTMLFormElement | null>
  errorDraft: Ref<string>
  wrapper: VueWrapper
} {
  const el = ref<HTMLFormElement | null>(null)
  const errorDraft = ref('')
  const TestForm = defineComponent({
    setup: () => {
      useFormAriaInvalid(el)
      return () =>
        h('form', { ref: el }, [
          h('input', { id: 'f-text', type: 'text' }),
          h('select', { id: 'f-select' }),
          h('textarea', { id: 'f-area' }),
          h('input', {
            'aria-describedby': 'f-hint',
            'data-error': 'f-err-error',
            id: 'f-err',
            required: true,
            type: 'text',
            value: errorDraft.value,
          }),
          h('span', { id: 'f-hint' }, 'hint text'),
          h('span', { id: 'f-err-error' }, 'error text'),
        ])
    },
  })
  const wrapper = mount(TestForm)
  wrappers.push(wrapper)
  return { el, errorDraft, wrapper }
}

describe('useFormAriaInvalid', () => {
  afterEach(() => {
    for (const wrapper of wrappers.splice(0)) wrapper.unmount()
    vi.restoreAllMocks()
  })

  it('should set aria-invalid="false" on every field on mount', () => {
    const { wrapper } = mountForm()
    for (const el of wrapper.findAll('input, select, textarea')) {
      expect(el.element.getAttribute('aria-invalid')).toBe('false')
    }
  })

  it('should keep the error id out of aria-describedby while the field is valid', () => {
    const { wrapper } = mountForm()
    const input = wrapper.find('input#f-err').element
    expect(input.getAttribute('aria-describedby')).toBe('f-hint')
  })

  it('should sync aria-invalid="true" and link the error id on blur', () => {
    const { wrapper } = mountForm()
    const input = wrapper.find('input#f-err').element
    const originalMatches = input.matches.bind(input)
    vi.spyOn(input, 'matches').mockImplementation(selector =>
      selector === ':user-invalid' ? true : originalMatches(selector)
    )
    input.dispatchEvent(new Event('blur'))
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe('f-hint f-err-error')
  })

  it('should sync aria-invalid="false" and unlink the error id on input', () => {
    const { wrapper } = mountForm()
    const input = wrapper.find('input#f-err').element
    const originalMatches = input.matches.bind(input)
    const spy = vi
      .spyOn(input, 'matches')
      .mockImplementation(selector =>
        selector === ':user-invalid' ? true : originalMatches(selector)
      )
    input.dispatchEvent(new Event('blur'))
    expect(input.getAttribute('aria-describedby')).toBe('f-hint f-err-error')
    spy.mockImplementation(selector =>
      selector === ':user-invalid' ? false : originalMatches(selector)
    )
    input.dispatchEvent(new Event('input'))
    expect(input.getAttribute('aria-invalid')).toBe('false')
    expect(input.getAttribute('aria-describedby')).toBe('f-hint')
  })

  it('should re-sync after a programmatic value change (stale aria after a reactive write)', async () => {
    const { errorDraft, wrapper } = mountForm()
    const input = wrapper.find('input#f-err').element
    const originalMatches = input.matches.bind(input)
    const spy = vi
      .spyOn(input, 'matches')
      .mockImplementation(selector =>
        selector === ':user-invalid' ? true : originalMatches(selector)
      )
    input.dispatchEvent(new Event('blur'))
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe('f-hint f-err-error')

    // A reactive write (e.g. a watch resetting the draft) fires no user events:
    // the browser-side validity can still change, so aria must follow.
    spy.mockImplementation(selector =>
      selector === ':user-invalid' ? false : originalMatches(selector)
    )
    errorDraft.value = 'wss://example.com'
    await nextTick()
    expect(input.getAttribute('aria-invalid')).toBe('false')
    expect(input.getAttribute('aria-describedby')).toBe('f-hint')
  })

  it('should sync aria-invalid="true" when a plain field matches :user-invalid on blur', () => {
    const { wrapper } = mountForm()
    const input = wrapper.find('input#f-text').element
    const originalMatches = input.matches.bind(input)
    vi.spyOn(input, 'matches').mockImplementation(selector =>
      selector === ':user-invalid' ? true : originalMatches(selector)
    )
    input.dispatchEvent(new Event('blur'))
    expect(input.getAttribute('aria-invalid')).toBe('true')
  })
})
