import { isDev } from './env.js'

export const getFromLocalStorage = <T>(key: string, defaultValue: T): T => {
  try {
    const item = localStorage.getItem(key)
    return item != null ? (JSON.parse(item) as T) : defaultValue
  } catch {
    if (isDev()) {
      console.debug(`[localStorage] Failed to read key '${key}', using default`)
    }
    return defaultValue
  }
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export const setToLocalStorage = <T>(key: string, value: T): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // localStorage.setItem() can throw:
    // - QuotaExceededError when the origin's storage quota is genuinely exceeded
    // - SecurityError when storage is blocked by user settings or browser policies
    //   (e.g., "Block All Cookies" in Safari, third-party iframe in Chrome, file: URLs)
    if (isDev()) {
      console.debug(`[localStorage] Failed to write key '${key}'`)
    }
  }
}

export const deleteFromLocalStorage = (key: string): void => {
  try {
    localStorage.removeItem(key)
  } catch {
    if (isDev()) {
      console.debug(`[localStorage] Failed to delete key '${key}'`)
    }
  }
}

/**
 * Deletes all localStorage entries whose key includes the given pattern.
 * @param pattern - Substring to match against localStorage keys
 */
export const deleteLocalStorageByKeyPattern = (pattern: string): void => {
  try {
    const keysToDelete = Object.keys(localStorage).filter(key => key.includes(pattern))
    for (const key of keysToDelete) {
      deleteFromLocalStorage(key)
    }
  } catch {
    if (isDev()) {
      console.debug(`[localStorage] Failed to delete keys matching '${pattern}'`)
    }
  }
}
