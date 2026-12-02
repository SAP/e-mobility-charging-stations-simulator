import { getCurrentScope, onScopeDispose } from 'vue'
import { useToast } from 'vue-toast-notification'

/**
 * Keeps action feedback observable after its inline display has been disposed.
 * While the owning scope is alive, the caller's inline feedback remains the only announcement.
 * @returns Toast callbacks that only notify after scope disposal
 */
export function useLateFeedback (): {
  error: (message: string) => void
  success: (message: string) => void
} {
  const $toast = useToast()
  let disposed = false
  if (getCurrentScope() != null) {
    onScopeDispose(() => {
      disposed = true
    })
  }

  return {
    error: message => {
      if (disposed) $toast.error(message)
    },
    success: message => {
      if (disposed) $toast.success(message)
    },
  }
}
