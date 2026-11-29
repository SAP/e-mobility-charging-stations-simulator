/**
 * @file Tests for SkinLoadError and SkinLoading shared components
 * @description Verifies that the skin loading/error boundary components render correctly
 */
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import SkinLoadError from '@/shared/components/SkinLoadError.vue'
import SkinLoading from '@/shared/components/SkinLoading.vue'

describe('SkinComponents', () => {
  describe('SkinLoadError', () => {
    it('should render an error message', () => {
      const wrapper = mount(SkinLoadError)
      expect(wrapper.text()).toContain('Failed to load skin layout.')
    })
  })

  describe('SkinLoading', () => {
    it('should render a spinner element', () => {
      const wrapper = mount(SkinLoading)
      expect(wrapper.find('.skin-loading__spinner').exists()).toBe(true)
    })

    it('should render loading text', () => {
      const wrapper = mount(SkinLoading)
      expect(wrapper.text()).toContain('Loading')
    })
  })
})
