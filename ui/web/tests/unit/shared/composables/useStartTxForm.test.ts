/**
 * @file Tests for useStartTxForm composable
 * @description Tests for the useStartTxForm shared composable.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockAuthorize = vi.fn().mockResolvedValue({ status: 'success' })
const mockStartTransaction = vi.fn().mockResolvedValue({ status: 'success' })

vi.mock('@/core/index.js', () => ({
  useUIClient: () => ({
    authorize: mockAuthorize,
    startTransaction: mockStartTransaction,
  }),
}))

vi.mock('ui-common', () => ({
  convertToInt: (v: string) => Number.parseInt(v, 10),
  OCPPVersion: { VERSION_16: '1.6', VERSION_20: '2.0', VERSION_201: '2.0.1' },
}))

import { OCPPVersion } from 'ui-common'

import { type StartTxFormConfig, useStartTxForm } from '@/shared/composables/useStartTxForm.js'

/**
 * Builds a StartTxFormConfig with the common shape, overriding the given fields.
 * Most tests only care about the collaborators, not the identity defaults.
 * @param overrides - Fields to override; defaults match the canonical fixture shape
 * @returns A config ready for useStartTxForm
 */
function makeForm (overrides: Partial<StartTxFormConfig> = {}): StartTxFormConfig {
  return {
    connectorId: '1',
    evseId: undefined,
    hashId: 'hash1',
    ocppVersion: undefined,
    ...overrides,
  }
}

describe('useStartTxForm', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('should initialize with default state', () => {
    const { formState } = useStartTxForm(makeForm())
    expect(formState.value.idTag).toBe('')
    expect(formState.value.authorizeIdTag).toBe(true)
  })

  it('should reset form to defaults', () => {
    const { formState, resetForm } = useStartTxForm(makeForm())
    formState.value.idTag = 'TAG001'
    formState.value.authorizeIdTag = false
    resetForm()
    expect(formState.value.idTag).toBe('')
    expect(formState.value.authorizeIdTag).toBe(true)
  })

  it('should call startTransaction with correct params on submit', async () => {
    const { formState, submitForm } = useStartTxForm(
      makeForm({ connectorId: '2', evseId: 1, ocppVersion: OCPPVersion.VERSION_16 })
    )
    formState.value.idTag = 'TAG001'
    await submitForm()
    expect(mockStartTransaction).toHaveBeenCalledWith('hash1', {
      connectorId: 2,
      evseId: 1,
      idTag: 'TAG001',
      ocppVersion: OCPPVersion.VERSION_16,
    })
  })

  it('should pass undefined idTag when empty on submit', async () => {
    const { formState, submitForm } = useStartTxForm(makeForm())
    formState.value.authorizeIdTag = false
    await submitForm()
    expect(mockStartTransaction).toHaveBeenCalledWith('hash1', {
      connectorId: 1,
      evseId: undefined,
      idTag: undefined,
      ocppVersion: undefined,
    })
  })

  it('should authorize first when authorizeIdTag is true', async () => {
    const { formState, submitForm } = useStartTxForm(makeForm())
    formState.value.authorizeIdTag = true
    formState.value.idTag = 'TAG001'
    await submitForm()
    expect(mockAuthorize).toHaveBeenCalledWith('hash1', 'TAG001', undefined)
    expect(mockStartTransaction).toHaveBeenCalled()
  })

  it('should call onError when authorizeIdTag is true but idTag is empty', async () => {
    const onError = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onError } }))
    formState.value.authorizeIdTag = true
    formState.value.idTag = ''
    await submitForm()
    expect(onError).toHaveBeenCalledWith('Please provide an RFID tag to authorize')
    expect(mockStartTransaction).not.toHaveBeenCalled()
  })

  it('should handle authorize failure', async () => {
    mockAuthorize.mockRejectedValueOnce(new Error('auth failed'))
    const onError = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onError } }))
    formState.value.authorizeIdTag = true
    formState.value.idTag = 'TAG001'
    const result = await submitForm()
    expect(result).toBe(false)
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'authorize')
    expect(mockStartTransaction).not.toHaveBeenCalled()
  })

  it('should handle startTransaction failure', async () => {
    mockStartTransaction.mockRejectedValueOnce(new Error('tx failed'))
    const onError = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onError } }))
    formState.value.idTag = 'TAG001'
    const result = await submitForm()
    expect(result).toBe(false)
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'startTransaction')
  })

  it('should call onCleanup on authorize failure', async () => {
    mockAuthorize.mockRejectedValueOnce(new Error('auth failed'))
    const onCleanup = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onCleanup } }))
    formState.value.authorizeIdTag = true
    formState.value.idTag = 'TAG001'
    const result = await submitForm()
    expect(result).toBe(false)
    expect(onCleanup).toHaveBeenCalledOnce()
  })

  it('should call onCleanup in finally block on successful transaction', async () => {
    const onCleanup = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onCleanup } }))
    formState.value.authorizeIdTag = false
    await submitForm()
    expect(onCleanup).toHaveBeenCalledOnce()
  })

  it('should call onCleanup in finally block on transaction failure', async () => {
    mockStartTransaction.mockRejectedValueOnce(new Error('tx failed'))
    const onCleanup = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onCleanup } }))
    formState.value.authorizeIdTag = false
    const result = await submitForm()
    expect(result).toBe(false)
    expect(onCleanup).toHaveBeenCalledOnce()
  })

  it('should work without onCleanup option', async () => {
    const { formState, submitForm } = useStartTxForm(makeForm())
    formState.value.authorizeIdTag = false
    const result = await submitForm()
    expect(result).toBe(true)
  })

  it('should call onError with step "authorize" on authorize failure', async () => {
    mockAuthorize.mockRejectedValueOnce(new Error('auth failed'))
    const onError = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onError } }))
    formState.value.authorizeIdTag = true
    formState.value.idTag = 'TAG001'
    await submitForm()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'authorize')
  })

  it('should call onError with step "startTransaction" on startTransaction failure', async () => {
    mockStartTransaction.mockRejectedValueOnce(new Error('tx failed'))
    const onError = vi.fn()
    const { formState, submitForm } = useStartTxForm(makeForm({ options: { onError } }))
    formState.value.authorizeIdTag = false
    formState.value.idTag = 'TAG001'
    await submitForm()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'startTransaction')
  })
})
