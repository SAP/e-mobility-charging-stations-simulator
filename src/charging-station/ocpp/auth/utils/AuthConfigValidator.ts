import { Constants, isNotEmptyArray, logger } from '../../../../utils/index.js'
import { type AuthConfiguration, AuthenticationError, AuthErrorCode } from '../types/AuthTypes.js'

const moduleName = 'AuthConfigValidator'

const AUTH_CACHE_TTL_MIN_SECONDS = 60
const AUTH_CACHE_TTL_MAX_SECONDS = Constants.SECONDS_PER_DAY
const AUTH_CACHE_MIN_ENTRIES = 10
const AUTH_TIMEOUT_MIN_SECONDS = 5
const AUTH_TIMEOUT_MAX_SECONDS = 60

/**
 * Warn if no authentication method is enabled in the configuration.
 * @param config - Authentication configuration to check
 */
function checkAuthMethodsEnabled (config: AuthConfiguration): void {
  const hasLocalList = config.localAuthListEnabled
  const hasCache = config.authorizationCacheEnabled
  const hasRemote = config.remoteAuthorization ?? false
  const hasCertificate = config.certificateAuthEnabled
  const hasOffline = config.offlineAuthorizationEnabled

  if (!hasLocalList && !hasCache && !hasRemote && !hasCertificate && !hasOffline) {
    logger.warn(
      `${moduleName}: No authentication method is enabled. All authorization requests will fail unless at least one method is enabled.`
    )
  }

  const enabledMethods: string[] = []
  if (hasLocalList) enabledMethods.push('local list')
  if (hasCache) enabledMethods.push('cache')
  if (hasRemote) enabledMethods.push('remote')
  if (hasCertificate) enabledMethods.push('certificate')
  if (hasOffline) enabledMethods.push('offline')

  if (isNotEmptyArray(enabledMethods)) {
    logger.debug(`${moduleName}: Enabled authentication methods: ${enabledMethods.join(', ')}`)
  }
}

/**
 * Validate authentication configuration.
 * @param config - Configuration to validate
 * @throws {AuthenticationError} If configuration is invalid
 */
function validate (config: AuthConfiguration): void {
  if (config.authorizationCacheEnabled) {
    validateCacheConfig(config)
  }

  if (config.localAuthListEnabled) {
    validateLocalAuthListConfig(config)
  }

  validateTimeout(config)
  validateOfflineConfig(config)
  checkAuthMethodsEnabled(config)

  logger.debug(`${moduleName}: Configuration validated successfully`)
}

/**
 * Validate cache-related configuration values.
 * @param config - Authentication configuration with cache settings
 */
function validateCacheConfig (config: AuthConfiguration): void {
  validatePositiveIntegerConfig(config.authorizationCacheLifetime, 'authorizationCacheLifetime', {
    max: AUTH_CACHE_TTL_MAX_SECONDS,
    maxWarning: `${moduleName}: authorizationCacheLifetime is very long (${String(config.authorizationCacheLifetime)}s). This may lead to stale authorizations.`,
    min: AUTH_CACHE_TTL_MIN_SECONDS,
    minWarning: `${moduleName}: authorizationCacheLifetime is very short (${String(config.authorizationCacheLifetime)}s). Consider using at least ${String(AUTH_CACHE_TTL_MIN_SECONDS)}s for efficiency.`,
  })

  validatePositiveIntegerConfig(config.maxCacheEntries, 'maxCacheEntries', {
    min: AUTH_CACHE_MIN_ENTRIES,
    minWarning: `${moduleName}: maxCacheEntries is very small (${String(config.maxCacheEntries)}). Cache may be ineffective with frequent evictions.`,
  })
}

/**
 * Validate local auth list configuration values.
 * @param config - Authentication configuration with local auth list settings
 */
function validateLocalAuthListConfig (config: AuthConfiguration): void {
  validatePositiveIntegerConfig(config.maxLocalAuthListEntries, 'maxLocalAuthListEntries')
}

/**
 * Validate offline authorization configuration consistency.
 * @param config - Authentication configuration with offline settings
 */
function validateOfflineConfig (config: AuthConfiguration): void {
  if (config.allowOfflineTxForUnknownId && !config.offlineAuthorizationEnabled) {
    logger.warn(
      `${moduleName}: allowOfflineTxForUnknownId is true but offlineAuthorizationEnabled is false. Unknown IDs will not be authorized.`
    )
  }

  if (
    config.offlineAuthorizationEnabled &&
    config.allowOfflineTxForUnknownId &&
    config.unknownIdAuthorization
  ) {
    logger.debug(
      `${moduleName}: Offline mode enabled with unknownIdAuthorization=${config.unknownIdAuthorization}`
    )
  }
}

/**
 * Validate a positive integer configuration value with optional range warnings.
 * @param value - Value to validate (undefined values are skipped unless required)
 * @param name - Configuration property name for error messages
 * @param options - Optional validation options
 * @param options.max - Maximum allowed value (warns if exceeded)
 * @param options.maxWarning - Custom warning message when max is exceeded
 * @param options.min - Minimum recommended value (warns if below)
 * @param options.minWarning - Custom warning message when min is not met
 * @param options.required - Whether the value is mandatory (throws if undefined)
 */
function validatePositiveIntegerConfig (
  value: number | undefined,
  name: string,
  options?: {
    max?: number
    maxWarning?: string
    min?: number
    minWarning?: string
    required?: boolean
  }
): void {
  if (value === undefined) {
    if (options?.required) {
      throw new AuthenticationError(
        `${name} is required`,
        AuthErrorCode.CONFIGURATION_ERROR
      )
    }
    return
  }

  if (!Number.isInteger(value)) {
    throw new AuthenticationError(`${name} must be an integer`, AuthErrorCode.CONFIGURATION_ERROR)
  }

  if (value <= 0) {
    throw new AuthenticationError(
      `${name} must be > 0, got ${String(value)}`,
      AuthErrorCode.CONFIGURATION_ERROR
    )
  }

  if (options?.min !== undefined && value < options.min) {
    logger.warn(options.minWarning ?? `${moduleName}: ${name} is very small (${String(value)}).`)
  }

  if (options?.max !== undefined && value > options.max) {
    logger.warn(options.maxWarning ?? `${moduleName}: ${name} is very long (${String(value)}).`)
  }
}

/**
 * Validate authorization timeout value.
 * @param config - Authentication configuration with timeout setting
 */
function validateTimeout (config: AuthConfiguration): void {
  validatePositiveIntegerConfig(config.authorizationTimeout, 'authorizationTimeout', {
    max: AUTH_TIMEOUT_MAX_SECONDS,
    maxWarning: `${moduleName}: authorizationTimeout is very long (${String(config.authorizationTimeout)}s). Users may experience long waits.`,
    min: AUTH_TIMEOUT_MIN_SECONDS,
    minWarning: `${moduleName}: authorizationTimeout is very short (${String(config.authorizationTimeout)}s). This may cause premature timeouts.`,
    required: true,
  })
}

export const AuthConfigValidator = {
  validate,
}
