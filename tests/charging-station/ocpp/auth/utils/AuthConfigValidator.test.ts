/**
 * @file Tests for AuthConfigValidator
 * @description Unit tests for authentication configuration validation
 */

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import {
  type AuthConfiguration,
  AuthenticationError,
  AuthResultStatus,
} from '../../../../../src/charging-station/ocpp/auth/types/AuthTypes.js'
import { AuthConfigValidator } from '../../../../../src/charging-station/ocpp/auth/utils/AuthConfigValidator.js'
import { standardCleanup } from '../../../../helpers/TestLifecycleHelpers.js'

await describe('AuthConfigValidator', async () => {
  afterEach(() => {
    standardCleanup()
  })
  await describe('validate', async () => {
    await it('should accept valid configuration', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.doesNotThrow(() => {
        AuthConfigValidator.validate(config)
      })
    })

    await it('should reject negative authorizationCacheLifetime', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: -1,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject zero authorizationCacheLifetime', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 0,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject non-integer authorizationCacheLifetime', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600.5,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject negative maxCacheEntries', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: -1,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject zero maxCacheEntries', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 0,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject non-integer maxCacheEntries', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000.5,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject negative authorizationTimeout', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: -1,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject zero authorizationTimeout', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: 0,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject non-integer authorizationTimeout', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: 30.5,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should reject missing authorizationTimeout', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: undefined as unknown as number,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.throws(() => {
        AuthConfigValidator.validate(config)
      }, AuthenticationError)
    })

    await it('should accept configuration with cache disabled', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: false,
        authorizationCacheLifetime: 3600,
        authorizationTimeout: 30,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.doesNotThrow(() => {
        AuthConfigValidator.validate(config)
      })
    })

    await it('should accept minimal valid values', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 1,
        authorizationTimeout: 1,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 1,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.doesNotThrow(() => {
        AuthConfigValidator.validate(config)
      })
    })

    await it('should accept large valid values', () => {
      const config: AuthConfiguration = {
        allowOfflineTxForUnknownId: false,
        authKeyManagementEnabled: false,
        authorizationCacheEnabled: true,
        authorizationCacheLifetime: 100000,
        authorizationTimeout: 120,
        certificateAuthEnabled: false,
        certificateValidationStrict: false,
        localAuthListEnabled: true,
        localPreAuthorize: false,
        maxCacheEntries: 10000,
        offlineAuthorizationEnabled: true,
        unknownIdAuthorization: AuthResultStatus.INVALID,
      }

      assert.doesNotThrow(() => {
        AuthConfigValidator.validate(config)
      })
    })
  })
})
