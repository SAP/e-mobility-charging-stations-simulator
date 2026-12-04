import type { ToastPluginApi } from 'vue-toast-notification'

import { getCurrentScope, onScopeDispose } from 'vue'
import { useToast } from 'vue-toast-notification'

interface LateNotification {
  message: string
  method: 'error' | 'success'
  toast: ToastPluginApi
}

interface PendingNotifications {
  flush: () => void
  notifications: LateNotification[]
}

const pendingNotifications = new WeakMap<Document, PendingNotifications>()

/**
 * Keeps a notification outside the background of native modals: emits immediately when no modal
 * is open, otherwise waits until the last modal closes (native close event or DOM removal).
 * @param toast - The toast API to emit through
 * @param method - Notification severity
 * @param message - Literal notification text, escaped only when emitted
 */
export function notifyAfterModals (
  toast: ToastPluginApi,
  method: LateNotification['method'],
  message: string
): void {
  const ownerDocument = document
  const pending = pendingNotifications.get(ownerDocument)
  if (pending != null) {
    pending.notifications.push({ message, method, toast })
    pending.flush()
    return
  }
  if (ownerDocument.querySelector('dialog:modal') == null) {
    toast[method](escapeToastMessage(message))
    return
  }

  const notifications: LateNotification[] = [{ message, method, toast }]
  const flush = (): void => {
    if (ownerDocument.querySelector('dialog:modal') != null) return
    observer.disconnect()
    ownerDocument.removeEventListener('close', flush, true)
    pendingNotifications.delete(ownerDocument)
    for (const notification of notifications) {
      notification.toast[notification.method](escapeToastMessage(notification.message))
    }
  }
  // Teardown can detach a dialog before its queued native close event reaches document.
  const observer = new MutationObserver(flush)
  observer.observe(ownerDocument, { childList: true, subtree: true })
  pendingNotifications.set(ownerDocument, { flush, notifications })
  ownerDocument.addEventListener('close', flush, true)
}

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
      if (disposed) notifyAfterModals($toast, 'error', message)
    },
    success: message => {
      if (disposed) notifyAfterModals($toast, 'success', message)
    },
  }
}

/**
 * Encodes plain text for the toast library's HTML message renderer.
 * @param message - Literal action feedback
 * @returns HTML that renders the original text without interpreting markup
 */
function escapeToastMessage (message: string): string {
  return message.replace(/[&<>"']/g, character => {
    switch (character) {
      case '"':
        return '&quot;'
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      default:
        return '&#39;'
    }
  })
}
