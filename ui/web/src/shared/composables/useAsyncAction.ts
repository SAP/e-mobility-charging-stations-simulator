/**
 * @file useAsyncAction.ts
 * @description Shared async action executor with pending-key guard and toast notifications.
 */
import { getCurrentScope, onScopeDispose, reactive, readonly } from 'vue'
import { useToast } from 'vue-toast-notification'

/**
 * Creates a reactive pending-state map and a run() helper for async actions with toast notifications.
 *
 * Encapsulates the pending-key guard, toast feedback, and error logging pattern
 * shared across layout composables.
 * @param initialPending - Object defining the pending keys (e.g. `{ connection: false, startStop: false }`)
 * @param onRefresh - Called after each successful action to signal state has changed
 * @returns `{ pending, run }` — reactive pending map and action executor
 */
export function useAsyncAction<T extends Record<string, boolean>> (
  initialPending: T,
  onRefresh?: () => void
): {
  pending: Readonly<T>
  run: (
    key: keyof T,
    options: {
      action: () => Promise<unknown>
      errorMsg: string
      onSuccess?: () => void
      silent?: boolean
      successMsg: string
    }
  ) => Promise<boolean>
} {
  const $toast = useToast()
  /**
   * Reactive pending-state map. Access properties directly (e.g. `pending.connection`)
   * — do NOT destructure individual keys, as `reactive()` proxies lose reactivity on destructure.
   */
  const pending = reactive({ ...initialPending }) as T

  let disposed = false
  if (getCurrentScope() != null) {
    onScopeDispose(() => {
      disposed = true
    })
  }

  /**
   * Executes an async action with pending-key guard, toast feedback, and error logging.
   * @param key - The pending key to guard and track
   * @param options - Action configuration with action, messages, and optional success callback
   * @param options.action - The async operation to execute
   * @param options.errorMsg - Toast message and console prefix on failure
   * @param options.onSuccess - Optional callback invoked after success (before onRefresh)
   * @param options.silent - When true, skip toast notifications (in-dialog feedback only)
   * @param options.successMsg - Toast message on success
   * @returns Whether the action completed successfully
   */
  function run (
    key: keyof T,
    options: {
      action: () => Promise<unknown>
      errorMsg: string
      onSuccess?: () => void
      silent?: boolean
      successMsg: string
    }
  ): Promise<boolean> {
    const { action, errorMsg, onSuccess, silent, successMsg } = options
    if (pending[key]) return Promise.resolve(false)
    pending[key] = true as T[keyof T]
    return (async () => {
      try {
        await action()
        if (disposed) return false
        try {
          onSuccess?.()
        } catch (error: unknown) {
          console.error('Error in onSuccess callback:', error)
        }
        if (!silent) $toast.success(successMsg)
        try {
          onRefresh?.()
        } catch (error: unknown) {
          console.error('Error in onRefresh callback:', error)
        }
        return true
      } catch (error: unknown) {
        if (disposed) return false
        console.error(`${errorMsg}:`, error)
        if (!silent) $toast.error(errorMsg)
        return false
      } finally {
        if (!disposed) {
          pending[key] = false as T[keyof T]
        }
      }
    })()
  }

  return { pending: readonly(pending) as Readonly<T>, run }
}
