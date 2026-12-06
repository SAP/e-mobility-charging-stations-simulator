/**
 * @file Tests for LocalAuthStrategy DisablePostAuthorize behavior
 * @description Tests for C10.FR.03, C12.FR.05, C14.FR.03 conformance
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { LocalAuthStrategy } from '../../../../../src/charging-station/ocpp/auth/strategies/LocalAuthStrategy.js'
import {
  AuthenticationMethod,
  AuthResultStatus,
  IdentifierType,
} from '../../../../../src/charging-station/ocpp/auth/types/AuthTypes.js'
import { standardCleanup } from '../../../../helpers/TestLifecycleHelpers.js'
import {
  createMockAuthCache,
  createMockAuthorizationResult,
  createMockAuthRequest,
  createMockIdentifier,
  createMockLocalAuthListManager,
  createTestAuthConfig,
} from '../helpers/MockFactories.js'

await describe('LocalAuthStrategy - DisablePostAuthorize', async () => {
  let strategy: LocalAuthStrategy

  afterEach(() => {
    standardCleanup()
  })

  await describe('C10.FR.03 - cache post-authorize', async () => {
    await it('should accept non-Accepted cached token without re-auth when DisablePostAuthorize=true', () => {
      // Arrange
      const blockedResult = createMockAuthorizationResult({
        method: AuthenticationMethod.CACHE,
        status: AuthResultStatus.BLOCKED,
      })
      const mockAuthCache = createMockAuthCache({
        get: () => blockedResult,
      })
      strategy = new LocalAuthStrategy(undefined, mockAuthCache)
      const config = createTestAuthConfig({
        authorizationCacheEnabled: true,
        disablePostAuthorize: true,
      })
      strategy.initialize(config)
      const request = createMockAuthRequest({
        identifier: createMockIdentifier('BLOCKED-TAG', IdentifierType.ISO14443),
      })

      // Act
      const result = strategy.authenticate(request, config)

      // Assert
      assert.notStrictEqual(result, undefined)
      assert.strictEqual(result?.status, AuthResultStatus.BLOCKED)
      assert.strictEqual(result.method, AuthenticationMethod.CACHE)
    })

    await it('should trigger re-auth for non-Accepted cached token when DisablePostAuthorize=false', () => {
      // Arrange
      const blockedResult = createMockAuthorizationResult({
        method: AuthenticationMethod.CACHE,
        status: AuthResultStatus.BLOCKED,
      })
      const mockAuthCache = createMockAuthCache({
        get: () => blockedResult,
      })
      strategy = new LocalAuthStrategy(undefined, mockAuthCache)
      const config = createTestAuthConfig({
        authorizationCacheEnabled: true,
        disablePostAuthorize: false,
      })
      strategy.initialize(config)
      const request = createMockAuthRequest({
        identifier: createMockIdentifier('BLOCKED-TAG', IdentifierType.ISO14443),
      })

      // Act
      const result = strategy.authenticate(request, config)

      // Assert - undefined signals orchestrator should try remote strategy
      assert.strictEqual(result, undefined)
    })

    await it('should defer to remote auth without applying offline fallback when cached token is non-Accepted', () => {
      // Arrange
      const blockedResult = createMockAuthorizationResult({
        method: AuthenticationMethod.CACHE,
        status: AuthResultStatus.BLOCKED,
      })
      const mockAuthCache = createMockAuthCache({
        get: () => blockedResult,
      })
      strategy = new LocalAuthStrategy(undefined, mockAuthCache)
      const config = createTestAuthConfig({
        allowOfflineTxForUnknownId: true,
        authorizationCacheEnabled: true,
        disablePostAuthorize: false,
        offlineAuthorizationEnabled: true,
      })
      strategy.initialize(config)
      const request = createMockAuthRequest({
        allowOffline: true,
        identifier: createMockIdentifier('BLOCKED-TAG', IdentifierType.ISO14443),
      })

      // Act
      const result = strategy.authenticate(request, config)

      // Assert - undefined signals orchestrator should try remote strategy (C10.FR.03)
      assert.strictEqual(result, undefined)
    })
  })

  await describe('C14.FR.03 - local list post-authorize', async () => {
    await it('should accept non-Accepted local list token without re-auth when DisablePostAuthorize=true', () => {
      const localListManager = createMockLocalAuthListManager({
        getEntry: () => ({
          identifier: 'BLOCKED-TAG',
          status: 'Blocked',
        }),
      })
      strategy = new LocalAuthStrategy(localListManager, undefined)
      const config = createTestAuthConfig({
        disablePostAuthorize: true,
        localAuthListEnabled: true,
      })
      strategy.initialize(config)
      const request = createMockAuthRequest({
        identifier: createMockIdentifier('BLOCKED-TAG', IdentifierType.ISO14443),
      })

      const result = strategy.authenticate(request, config)

      assert.notStrictEqual(result, undefined)
      assert.strictEqual(result?.status, AuthResultStatus.BLOCKED)
      assert.strictEqual(result.method, AuthenticationMethod.LOCAL_LIST)
    })

    await it('should defer to remote auth without consulting cache when local list token is non-Accepted', () => {
      // Arrange
      const localListManager = createMockLocalAuthListManager({
        getEntry: () => ({
          identifier: 'BLOCKED-TAG',
          status: 'Blocked',
        }),
      })
      const acceptedResult = createMockAuthorizationResult({
        method: AuthenticationMethod.CACHE,
        status: AuthResultStatus.ACCEPTED,
      })
      const mockAuthCache = createMockAuthCache({
        get: () => acceptedResult,
      })
      strategy = new LocalAuthStrategy(localListManager, mockAuthCache)
      const config = createTestAuthConfig({
        authorizationCacheEnabled: true,
        disablePostAuthorize: false,
        localAuthListEnabled: true,
      })
      strategy.initialize(config)
      const request = createMockAuthRequest({
        identifier: createMockIdentifier('BLOCKED-TAG', IdentifierType.ISO14443),
      })

      // Act
      const result = strategy.authenticate(request, config)

      // Assert - undefined signals orchestrator should try remote strategy (C14.FR.03)
      assert.strictEqual(result, undefined)
    })
  })

  await describe('default behavior', async () => {
    await it('should trigger re-auth when DisablePostAuthorize not configured (defaults to enabled)', () => {
      // Arrange
      const blockedResult = createMockAuthorizationResult({
        method: AuthenticationMethod.CACHE,
        status: AuthResultStatus.BLOCKED,
      })
      const mockAuthCache = createMockAuthCache({
        get: () => blockedResult,
      })
      strategy = new LocalAuthStrategy(undefined, mockAuthCache)
      const config = createTestAuthConfig({
        authorizationCacheEnabled: true,
      })
      strategy.initialize(config)
      const request = createMockAuthRequest({
        identifier: createMockIdentifier('BLOCKED-TAG', IdentifierType.ISO14443),
      })

      // Act
      const result = strategy.authenticate(request, config)

      // Assert - undefined signals orchestrator should try remote strategy (C10.FR.03)
      assert.strictEqual(result, undefined)
    })
  })
})
