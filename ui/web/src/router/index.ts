import { h } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'

import { ROUTE_NAMES } from '@/core/index.js'

/** Placeholder component for routes where the skin layout handles all rendering. */
const PassthroughRoute = { render: () => null } as const

/**
 * Routes serve the skin layout, which renders content directly.
 * The home route (`/`) renders null — layout components handle all rendering.
 * Unknown routes render a 404 placeholder and are redirected home by the beforeEach hook.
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
      component: {
        render: () =>
          h(
            'p',
            {
              style:
                'padding: var(--spacing-md, 1rem); text-align: center; color: var(--color-text, inherit)',
            },
            '404 — Page not found'
          ),
      },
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
