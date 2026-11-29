import { createRouter, createWebHistory } from 'vue-router'

import { ROUTE_NAMES } from '@/core/index.js'

/** Placeholder component for routes where the skin layout handles all rendering. */
const PassthroughRoute = { render: () => null } as const

/**
 * Routes serve the skin layout, which renders content directly.
 * The home route (`/`) renders null — layout components handle all rendering.
 * Unknown routes are redirected home by the beforeEach hook.
 */
export const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      component: PassthroughRoute,
      name: ROUTE_NAMES.CHARGING_STATIONS,
      path: '/',
    },
    {
      component: PassthroughRoute,
      name: ROUTE_NAMES.NOT_FOUND,
      path: '/:pathMatch(.*)*',
    },
  ],
})

router.beforeEach(to => {
  if (to.name === ROUTE_NAMES.NOT_FOUND) {
    return { name: ROUTE_NAMES.CHARGING_STATIONS }
  }
})
