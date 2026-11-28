/**
 * @file Tests for router configuration
 * @description Tests for the home route and the 404 fallback redirect.
 */
import { describe, expect, it } from 'vitest'

import { ROUTE_NAMES } from '@/core/index.js'
import { router } from '@/router/index.js'

describe('router', () => {
  it('should resolve the home route to charging-stations', async () => {
    await router.push('/')
    expect(router.currentRoute.value.name).toBe(ROUTE_NAMES.CHARGING_STATIONS)
  })

  it('should redirect unknown routes to charging-stations', async () => {
    await router.push('/definitely-not-a-real-route')
    expect(router.currentRoute.value.name).toBe(ROUTE_NAMES.CHARGING_STATIONS)
  })
})
