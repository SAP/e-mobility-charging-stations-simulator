import { EMPTY_VALUE_PLACEHOLDER } from '@/core/index.js'

/**
 * Formats a supervision URL for display. Strips the pathname when it is '/'.
 * Returns `EMPTY_VALUE_PLACEHOLDER` for undefined/empty input.
 * @param url - The raw supervision URL string
 * @returns A formatted display string
 */
export function formatSupervisionUrl (url: string | undefined): string {
  const trimmed = url?.trim()
  if (!trimmed) {
    return EMPTY_VALUE_PLACEHOLDER
  }

  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.protocol}//${parsed.host}${pathname}`
  } catch {
    return trimmed
  }
}
