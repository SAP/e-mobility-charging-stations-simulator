import type { ConfigurationKey } from 'ui-common'

/**
 * Formats the confirmation for an accepted configuration update.
 * Uses key metadata because the UI response does not expose the reboot status.
 * @param configurationKey - Updated key and its reboot requirement
 * @returns Confirmation text for inline and late feedback
 */
export function formatConfigurationUpdateMessage (
  configurationKey: Pick<ConfigurationKey, 'key' | 'reboot'>
): string {
  return configurationKey.reboot === true
    ? `Configuration key '${configurationKey.key}' set, reboot required to take effect`
    : `Configuration key '${configurationKey.key}' successfully set`
}
