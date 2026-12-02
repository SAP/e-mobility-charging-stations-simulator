/**
 * @file Tests for modern station and connector dialogs
 * @description Verifies form payloads, validation, inline feedback and results after dismissal.
 */
import { flushPromises, mount } from '@vue/test-utils'
import {
  OCPP16ChargePointErrorCode,
  OCPP16ChargePointStatus,
  OCPP20ConnectorStatusEnumType,
  OCPPVersion,
  ResponseStatus,
  ServerFailureError,
} from 'ui-common'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Component, defineComponent, nextTick, ref } from 'vue'

import {
  chargingStationsKey,
  EMPTY_VALUE_PLACEHOLDER,
  MASKED_VALUE_PLACEHOLDER,
  templatesKey,
  uiClientKey,
} from '@/core/index.js'

// Mock Modal to render slots inline, so `wrapper.find()` works.
vi.mock('@/skins/modern/components/ModernModal.vue', () => ({
  default: defineComponent({
    emits: ['close'],
    name: 'ModalStub',
    props: {
      closeOnBackdrop: { default: true, type: Boolean },
      title: { required: true, type: String },
    },
    template:
      '<div class="stub-modal"><h2>{{ title }}</h2><div class="stub-modal__body"><slot /></div><div class="stub-modal__foot"><slot name="footer" /></div></div>',
  }),
}))

import AddStationsDialog from '@/skins/modern/components/dialogs/AddStationsDialog.vue'
import AuthorizeDialog from '@/skins/modern/components/dialogs/AuthorizeDialog.vue'
import ChangeConfigurationDialog from '@/skins/modern/components/dialogs/ChangeConfigurationDialog.vue'
import SetConnectorStatusDialog from '@/skins/modern/components/dialogs/SetConnectorStatusDialog.vue'
import SetSupervisionUrlDialog from '@/skins/modern/components/dialogs/SetSupervisionUrlDialog.vue'
import ShowDetailsDialog from '@/skins/modern/components/dialogs/ShowDetailsDialog.vue'
import StartTransactionDialog from '@/skins/modern/components/dialogs/StartTransactionDialog.vue'

import { toastMock } from '../../../setup.js'
import {
  createChargingStationData,
  createStationInfo,
  createStationWithConfigurationKeys,
  TEST_HASH_ID,
  TEST_STATION_ID,
} from '../../constants.js'
import { createMockUIClient, type MockUIClient } from '../../helpers.js'

let mockClient: MockUIClient

describe('Dialogs', () => {
  beforeEach(() => {
    mockClient = createMockUIClient()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('AddStationsDialog', () => {
    /**
     * @param templates - Template names to provide to the dialog
     * @returns Mounted wrapper for AddStationsDialog
     */
    function mountDialog (templates = ['template-A.json', 'template-B.json']) {
      mockClient.listTemplates.mockResolvedValue({ status: ResponseStatus.SUCCESS, templates })
      return mount(AddStationsDialog, {
        global: {
          provide: {
            [templatesKey as symbol]: ref(templates),
            [uiClientKey as symbol]: mockClient,
          },
        },
      })
    }

    it('should render template options', () => {
      const wrapper = mountDialog()
      expect(wrapper.text()).toContain('template-A.json')
      expect(wrapper.text()).toContain('template-B.json')
    })

    it('should submit payload on success and emit close', async () => {
      const wrapper = mountDialog()
      await wrapper.find('#modern-add-template').setValue('template-A.json')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.addChargingStations).toHaveBeenCalledWith(
        'template-A.json',
        1,
        expect.objectContaining({
          autoStart: false,
          baseName: undefined,
          fixedName: undefined,
          supervisionPassword: undefined,
          supervisionUrls: undefined,
          supervisionUser: undefined,
        })
      )
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should send fixedName=true when baseName set and checkbox checked', async () => {
      const wrapper = mountDialog()
      await wrapper.find('#modern-add-template').setValue('template-A.json')
      const textInputs = wrapper.findAll('input[type="text"]')
      await textInputs[0].setValue('MY-BASE')
      const checkboxes = wrapper.findAll('input[type="checkbox"]')
      await checkboxes[0].setValue(true)
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.addChargingStations).toHaveBeenCalledWith(
        'template-A.json',
        1,
        expect.objectContaining({ baseName: 'MY-BASE', fixedName: true })
      )
    })

    it('should pass supervision url and credentials when filled', async () => {
      const wrapper = mountDialog()
      await wrapper.find('#modern-add-template').setValue('template-A.json')
      await wrapper.find('input[type="url"]').setValue('wss://example.com/ocpp')
      const textInputs = wrapper.findAll('input[type="text"]')
      await textInputs[1].setValue('alice')
      await wrapper.find('input[type="password"]').setValue('secret')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.addChargingStations).toHaveBeenCalledWith(
        'template-A.json',
        1,
        expect.objectContaining({
          supervisionPassword: 'secret',
          supervisionUrls: 'wss://example.com/ocpp',
          supervisionUser: 'alice',
        })
      )
    })

    it('should cancel and emit close', async () => {
      const wrapper = mountDialog()
      await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
      await flushPromises()
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should link supervision hint to its fields via aria-describedby', () => {
      const wrapper = mountDialog()
      for (const id of ['#modern-add-url', '#modern-add-user', '#modern-add-pass']) {
        expect(wrapper.find(id).element.getAttribute('aria-describedby')).toBe(
          'modern-add-sup-hint'
        )
      }
      expect(wrapper.find('#modern-add-sup-hint').exists()).toBe(true)
    })

    it('should render error spans for the template, count and URL fields', () => {
      const wrapper = mountDialog()
      const templateError = wrapper.find('#modern-add-template-error')
      expect(templateError.exists()).toBe(true)
      expect(templateError.text()).toContain('Select a template')

      const countError = wrapper.find('#modern-add-count-error')
      expect(countError.exists()).toBe(true)

      const urlError = wrapper.find('#modern-add-url-error')
      expect(urlError.exists()).toBe(true)
      expect(urlError.text()).toContain('valid URL')

      expect(wrapper.find('#modern-add-template').element.getAttribute('data-error')).toBe(
        'modern-add-template-error'
      )
      expect(wrapper.find('#modern-add-count').element.getAttribute('data-error')).toBe(
        'modern-add-count-error'
      )
      expect(wrapper.find('#modern-add-url').element.getAttribute('data-error')).toBe(
        'modern-add-url-error'
      )
    })
  })

  describe('SetSupervisionUrlDialog', () => {
    /**
     * @param stations - Charging station data to provide to the dialog
     * @returns Mounted wrapper for SetSupervisionUrlDialog
     */
    function mountDialog (stations = [createChargingStationData()]) {
      return mount(SetSupervisionUrlDialog, {
        global: {
          provide: {
            [chargingStationsKey as symbol]: ref(stations),
            [uiClientKey as symbol]: mockClient,
          },
        },
        props: { chargingStationId: TEST_STATION_ID, hashId: TEST_HASH_ID },
      })
    }

    it('should prefill URL stripped of trailing /chargingStationId', () => {
      const wrapper = mountDialog([
        createChargingStationData({
          supervisionUrl: `wss://host:9000/${TEST_STATION_ID}`,
        }),
      ])
      const input = wrapper.find<HTMLInputElement>('#modern-sup-url').element
      expect(input.value).toBe('wss://host:9000')
    })

    it.each([
      ['CS+1', 'CS%2B1'],
      ['CS@1', 'CS%401'],
      ['CS 1', 'CS%201'],
      ['FRESH#1', 'FRESH%231'],
    ])(
      'should prefill URL stripped of the percent-encoded identity %s',
      (chargingStationId, encodedChargingStationId) => {
        const wrapper = mountDialog([
          createChargingStationData({
            stationInfo: createStationInfo({ chargingStationId }),
            supervisionUrl: `wss://host:9000/OCPP16/${encodedChargingStationId}`,
          }),
        ])
        const input = wrapper.find<HTMLInputElement>('#modern-sup-url').element
        expect(input.value).toBe('wss://host:9000/OCPP16')
      }
    )

    it('should resend the base URL unchanged when only credentials are edited', async () => {
      const chargingStationId = 'CS+1'
      const wrapper = mountDialog([
        createChargingStationData({
          started: false,
          stationInfo: createStationInfo({ chargingStationId }),
          supervisionUrl: `wss://host:9000/OCPP16/${encodeURIComponent(chargingStationId)}`,
        }),
      ])
      await wrapper.find('#modern-sup-user').setValue('alice')
      await wrapper.find('#modern-sup-pass').setValue('pw')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.setSupervisionUrl).toHaveBeenCalledWith(
        TEST_HASH_ID,
        'wss://host:9000/OCPP16',
        'alice',
        'pw'
      )
    })

    it('should prefill username and password from stationInfo', () => {
      const wrapper = mountDialog([
        createChargingStationData({
          stationInfo: {
            baseName: 'CS',
            chargePointModel: 'm',
            chargePointVendor: 'v',
            chargingStationId: TEST_STATION_ID,
            hashId: TEST_HASH_ID,
            supervisionPassword: 'pw',
            supervisionUser: 'u',
            templateIndex: 0,
            templateName: 't',
          },
          supervisionUrl: `wss://host/${TEST_STATION_ID}`,
        }),
      ])
      const user = wrapper.find<HTMLInputElement>('#modern-sup-user').element
      const pass = wrapper.find<HTMLInputElement>('#modern-sup-pass').element
      expect(user.value).toBe('u')
      expect(pass.value).toBe('pw')
    })

    it('should fall back to empty strings when station not found', () => {
      const wrapper = mountDialog([])
      const input = wrapper.find<HTMLInputElement>('#modern-sup-url').element
      expect(input.value).toBe('')
    })

    it('should reject submission when URL is empty (programmatic submit bypasses native validation)', async () => {
      // Programmatic form submission bypasses the browser's constraint validation,
      // so this exercises the composable's garde instead of the native path.
      const wrapper = mountDialog([])
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('Supervision url is required')
      expect(mockClient.setSupervisionUrl).not.toHaveBeenCalled()
    })

    it('should send credentials and reconnects when station is started', async () => {
      const wrapper = mountDialog([
        createChargingStationData({
          started: true,
          supervisionUrl: `wss://host/${TEST_STATION_ID}`,
        }),
      ])
      await wrapper.find('#modern-sup-url').setValue('wss://new.example.com')
      await wrapper.find('#modern-sup-user').setValue('alice')
      await wrapper.find('#modern-sup-pass').setValue('pw')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.setSupervisionUrl).toHaveBeenCalledWith(
        TEST_HASH_ID,
        'wss://new.example.com',
        'alice',
        'pw'
      )
      expect(mockClient.closeConnection).toHaveBeenCalledWith(TEST_HASH_ID)
      expect(mockClient.openConnection).toHaveBeenCalledWith(TEST_HASH_ID)
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should not reconnect when station is stopped', async () => {
      const wrapper = mountDialog([
        createChargingStationData({
          started: false,
          supervisionUrl: `wss://host/${TEST_STATION_ID}`,
        }),
      ])
      await wrapper.find('#modern-sup-url').setValue('wss://new.example.com')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.setSupervisionUrl).toHaveBeenCalled()
      expect(mockClient.closeConnection).not.toHaveBeenCalled()
      expect(mockClient.openConnection).not.toHaveBeenCalled()
    })

    it('should skip reconnect when checkbox is unchecked', async () => {
      const wrapper = mountDialog([
        createChargingStationData({
          started: true,
          supervisionUrl: `wss://host/${TEST_STATION_ID}`,
        }),
      ])
      await wrapper.find('#modern-sup-url').setValue('wss://new.example.com')
      const reconnectBox = wrapper.find<HTMLInputElement>('input[type="checkbox"]')
      await reconnectBox.setValue(false)
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.closeConnection).not.toHaveBeenCalled()
      expect(mockClient.openConnection).not.toHaveBeenCalled()
    })

    it('should surface a partial-success error when reconnection fails', async () => {
      mockClient.closeConnection = vi.fn().mockRejectedValue(new Error('boom'))
      const wrapper = mountDialog([
        createChargingStationData({
          started: true,
          supervisionUrl: `wss://host/${TEST_STATION_ID}`,
        }),
      ])
      await wrapper.find('#modern-sup-url').setValue('wss://new.example.com')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('Supervision URL saved, but reconnection failed')
      expect(mockClient.openConnection).not.toHaveBeenCalled()
      expect(wrapper.emitted('close')).toBeUndefined()
      expect(toastMock.success).not.toHaveBeenCalled()
    })

    it('should preserve the draft and allow a retry after reconnection fails', async () => {
      mockClient.closeConnection = vi.fn().mockRejectedValue(new Error('boom'))
      const wrapper = mountDialog([
        createChargingStationData({
          started: true,
          supervisionUrl: `wss://host/${TEST_STATION_ID}`,
        }),
      ])
      await wrapper.find('#modern-sup-url').setValue('wss://new.example.com')
      await wrapper.find('#modern-sup-user').setValue('alice')
      await wrapper.find('#modern-sup-pass').setValue('pw')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('Supervision URL saved, but reconnection failed')
      // The draft is preserved: URL and credentials are still in the form
      expect(wrapper.find<HTMLInputElement>('#modern-sup-url').element.value).toBe(
        'wss://new.example.com'
      )
      expect(wrapper.find<HTMLInputElement>('#modern-sup-user').element.value).toBe('alice')
      expect(wrapper.find<HTMLInputElement>('#modern-sup-pass').element.value).toBe('pw')
      // Retry: the identical values are sent again and the draft still survives the failure
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.setSupervisionUrl).toHaveBeenCalledTimes(2)
      expect(mockClient.setSupervisionUrl).toHaveBeenLastCalledWith(
        TEST_HASH_ID,
        'wss://new.example.com',
        'alice',
        'pw'
      )
      expect(wrapper.find<HTMLInputElement>('#modern-sup-url').element.value).toBe(
        'wss://new.example.com'
      )
    })

    it('should emit close when cancel button is clicked', async () => {
      const wrapper = mountDialog([])
      await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
      await flushPromises()
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should link credentials and reconnect hints to their fields via aria-describedby', () => {
      const wrapper = mountDialog()
      expect(wrapper.find('#modern-sup-user').element.getAttribute('aria-describedby')).toBe(
        'modern-sup-cred-hint'
      )
      expect(wrapper.find('#modern-sup-pass').element.getAttribute('aria-describedby')).toBe(
        'modern-sup-cred-hint'
      )
      expect(wrapper.find('input[type="checkbox"]').element.getAttribute('aria-describedby')).toBe(
        'modern-sup-reconnect-hint'
      )
      expect(wrapper.find('#modern-sup-cred-hint').exists()).toBe(true)
      expect(wrapper.find('#modern-sup-reconnect-hint').exists()).toBe(true)
    })

    it('should render an error span for the supervision URL field', () => {
      const wrapper = mountDialog()
      const error = wrapper.find('#modern-sup-url-error')
      expect(error.exists()).toBe(true)
      expect(error.text()).toContain('valid supervision URL')
      expect(wrapper.find('#modern-sup-url').element.getAttribute('data-error')).toBe(
        'modern-sup-url-error'
      )
    })
  })

  describe('StartTransactionDialog', () => {
    /**
     * @param extraProps - Additional props to merge into the dialog's props
     * @returns Mounted wrapper for StartTransactionDialog
     */
    function mountDialog (extraProps: Record<string, unknown> = {}) {
      return mount(StartTransactionDialog, {
        global: { provide: { [uiClientKey as symbol]: mockClient } },
        props: {
          chargingStationId: TEST_STATION_ID,
          connectorId: '1',
          hashId: TEST_HASH_ID,
          ...extraProps,
        },
      })
    }

    it('should reject authorize-first when no idTag provided', async () => {
      const wrapper = mountDialog()
      const checkbox = wrapper.find<HTMLInputElement>('input[type="checkbox"]')
      await checkbox.setValue(true)
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('Please provide an RFID tag to authorize')
      expect(mockClient.authorize).not.toHaveBeenCalled()
      expect(mockClient.startTransaction).not.toHaveBeenCalled()
    })

    it('should authorize then start transaction when authorize-first checked', async () => {
      const wrapper = mountDialog()
      await wrapper.find('#modern-tx-idtag').setValue('RFID-01')
      const checkbox = wrapper.find<HTMLInputElement>('input[type="checkbox"]')
      await checkbox.setValue(true)
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.authorize).toHaveBeenCalledWith(TEST_HASH_ID, 'RFID-01', undefined)
      expect(mockClient.startTransaction).toHaveBeenCalledWith(
        TEST_HASH_ID,
        expect.objectContaining({ connectorId: 1, idTag: 'RFID-01' })
      )
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should skip authorize when checkbox is unchecked', async () => {
      const wrapper = mountDialog()
      const checkbox = wrapper.find<HTMLInputElement>('input[type="checkbox"]')
      await checkbox.setValue(false)
      await wrapper.find('#modern-tx-idtag').setValue('RFID-01')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.authorize).not.toHaveBeenCalled()
      expect(mockClient.startTransaction).toHaveBeenCalled()
    })

    it('should include evseId and ocppVersion from props', async () => {
      const wrapper = mountDialog({ evseId: 2, ocppVersion: OCPPVersion.VERSION_16 })
      await wrapper.find('#modern-tx-idtag').setValue('RFID-01')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.startTransaction).toHaveBeenCalledWith(
        TEST_HASH_ID,
        expect.objectContaining({ evseId: 2, ocppVersion: OCPPVersion.VERSION_16 })
      )
      expect(wrapper.text()).toContain('EVSE 2')
    })

    it('should show Connector-only target label when no evseId', () => {
      const wrapper = mountDialog()
      expect(wrapper.text()).toContain('Connector 1')
      expect(wrapper.text()).not.toContain('EVSE')
    })

    it('should show an in-dialog error when authorize fails', async () => {
      const wrapper = mountDialog()
      mockClient.authorize = vi.fn().mockRejectedValue(new Error('auth failed'))
      await wrapper.find('#modern-tx-idtag').setValue('BAD-TAG')
      const checkbox = wrapper.find<HTMLInputElement>('input[type="checkbox"]')
      await checkbox.setValue(true)
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('auth failed')
      expect(wrapper.find('[role="alert"]').exists()).toBe(true)
      expect(mockClient.startTransaction).not.toHaveBeenCalled()
    })

    it('should show an in-dialog error when startTransaction fails', async () => {
      const wrapper = mountDialog()
      mockClient.startTransaction = vi.fn().mockRejectedValue(new Error('tx failed'))
      await wrapper.find('#modern-tx-idtag').setValue('RFID')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('tx failed')
      expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    })

    it('should not close dialog when startTransaction rejects', async () => {
      const wrapper = mountDialog()
      mockClient.startTransaction = vi.fn().mockRejectedValue(
        new ServerFailureError({
          hashIdsFailed: [],
          responsesFailed: [
            {
              commandResponse: { idTagInfo: { status: 'Invalid' } },
              hashId: TEST_HASH_ID,
              status: ResponseStatus.FAILURE,
            },
          ],
          status: ResponseStatus.FAILURE,
        })
      )
      await wrapper.find('#modern-tx-idtag').setValue('BAD-TAG')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.emitted('close')).toBeUndefined()
    })

    it('should emit close when cancel button is clicked', async () => {
      const wrapper = mountDialog()
      await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
      await flushPromises()
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should link RFID hint to the input via aria-describedby', () => {
      const wrapper = mountDialog()
      expect(wrapper.find('#modern-tx-idtag').element.getAttribute('aria-describedby')).toBe(
        'modern-tx-hint'
      )
      expect(wrapper.find('#modern-tx-hint').exists()).toBe(true)
    })
  })

  describe('AuthorizeDialog', () => {
    /**
     * @returns Mounted wrapper for AuthorizeDialog
     */
    function mountDialog () {
      return mount(AuthorizeDialog, {
        global: { provide: { [uiClientKey as symbol]: mockClient } },
        props: { chargingStationId: TEST_STATION_ID, hashId: TEST_HASH_ID },
      })
    }

    it('should reject when idTag is empty', async () => {
      const wrapper = mountDialog()
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('Provide an RFID tag')
      expect(mockClient.authorize).not.toHaveBeenCalled()
    })

    it('should call authorize and emit close on success', async () => {
      const wrapper = mountDialog()
      await wrapper.find('#modern-auth-tag').setValue('GOOD')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.authorize).toHaveBeenCalledWith(TEST_HASH_ID, 'GOOD', undefined)
      expect(toastMock.success).toHaveBeenCalled()
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should surface ServerFailureError status and payload JSON panel', async () => {
      const wrapper = mountDialog()
      mockClient.authorize = vi.fn().mockRejectedValue(
        new ServerFailureError({
          hashIdsFailed: [],
          responsesFailed: [
            {
              commandResponse: { idTagInfo: { status: 'Blocked' } },
              hashId: TEST_HASH_ID,
              status: ResponseStatus.FAILURE,
            },
          ],
          status: ResponseStatus.FAILURE,
        })
      )
      await wrapper.find('#modern-auth-tag').setValue('BAD')
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('Blocked')
      expect(wrapper.find('.modern-form__error-details').exists()).toBe(true)
      expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    })

    it('should emit close when cancel is clicked', async () => {
      const wrapper = mountDialog()
      await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
      await flushPromises()
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should link RFID hint to the input via aria-describedby', () => {
      const wrapper = mountDialog()
      expect(wrapper.find('#modern-auth-tag').element.getAttribute('aria-describedby')).toBe(
        'modern-auth-hint'
      )
      expect(wrapper.find('#modern-auth-hint').exists()).toBe(true)
    })

    it('should render an error span for the RFID field with a data-error id', () => {
      const wrapper = mountDialog()
      const error = wrapper.find('#modern-auth-error')
      expect(error.exists()).toBe(true)
      expect(error.text()).toContain('Provide an RFID tag')
      const input = wrapper.find('#modern-auth-tag').element
      expect(input.getAttribute('data-error')).toBe('modern-auth-error')
      // The error id is not listed in the markup (hidden text is announced even when hidden)
      expect(input.getAttribute('aria-describedby')).toBe('modern-auth-hint')
    })
  })

  describe('SetConnectorStatusDialog', () => {
    const hashId = 'station-hash'
    const connectorId = 1
    const chargingStationId = 'CS001'

    /**
     * Mounts SetConnectorStatusDialog with optional prop overrides.
     * @param props - Optional props to override defaults
     * @param props.chargingStationId - Charging station display ID
     * @param props.connectorId - Connector identifier
     * @param props.evseId - EVSE identifier
     * @param props.hashId - Station hash identifier
     * @param props.ocppVersion - OCPP protocol version
     * @returns Mounted component wrapper
     */
    function mountDialog (
      props: {
        chargingStationId?: string
        connectorId?: number
        evseId?: number
        hashId?: string
        ocppVersion?: OCPPVersion
      } = {}
    ) {
      return mount(SetConnectorStatusDialog, {
        global: {
          provide: {
            [uiClientKey as symbol]: mockClient,
          },
        },
        props: {
          chargingStationId,
          connectorId,
          hashId,
          ...props,
        },
      })
    }

    it('should render OCPP 1.6 status options by default', () => {
      const wrapper = mountDialog()
      const options = wrapper.findAll('#modern-connector-status-select option')
      const values = options.map(o => (o.element as HTMLOptionElement).value)
      expect(values).toContain(OCPP16ChargePointStatus.FAULTED)
      expect(values).toContain(OCPP16ChargePointStatus.CHARGING)
      // OCPP 1.6 has more statuses than 2.0.x
      expect(values).toHaveLength(Object.values(OCPP16ChargePointStatus).length)
    })

    it('should render OCPP 2.0.x status options for OCPP 2.0.1 station', () => {
      const wrapper = mountDialog({ ocppVersion: OCPPVersion.VERSION_201 })
      const options = wrapper.findAll('#modern-connector-status-select option')
      const values = options.map(o => (o.element as HTMLOptionElement).value)
      expect(values).toContain(OCPP20ConnectorStatusEnumType.AVAILABLE)
      expect(values).toContain(OCPP20ConnectorStatusEnumType.FAULTED)
      // OCPP 2.0.x has fewer statuses than 1.6
      expect(values).toHaveLength(Object.values(OCPP20ConnectorStatusEnumType).length)
    })

    it('should call setConnectorStatus and close on submit', async () => {
      const wrapper = mountDialog()
      await wrapper
        .find('#modern-connector-status-select')
        .setValue(OCPP16ChargePointStatus.FAULTED)
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      expect(mockClient.setConnectorStatus).toHaveBeenCalledWith(
        hashId,
        connectorId,
        OCPP16ChargePointStatus.FAULTED,
        undefined,
        undefined,
        OCPP16ChargePointErrorCode.NO_ERROR
      )
      expect(toastMock.success).toHaveBeenCalledWith('Connector status updated')
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should display EVSE label when evseId is provided', () => {
      const wrapper = mountDialog({ evseId: 2 })
      expect(wrapper.text()).toContain('EVSE 2')
      expect(wrapper.text()).toContain(`Connector ${String(connectorId)}`)
    })

    it('should emit close when cancel is clicked', async () => {
      const wrapper = mountDialog()
      await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should link status and error-code hints to their selects via aria-describedby', () => {
      const wrapper = mountDialog()
      expect(
        wrapper.find('#modern-connector-status-select').element.getAttribute('aria-describedby')
      ).toBe('modern-status-hint')
      expect(
        wrapper.find('#modern-connector-error-code-select').element.getAttribute('aria-describedby')
      ).toBe('modern-error-code-hint')
      expect(wrapper.find('#modern-status-hint').exists()).toBe(true)
      expect(wrapper.find('#modern-error-code-hint').exists()).toBe(true)
    })
  })

  describe('ShowDetailsDialog', () => {
    /**
     * @param stations - Charging station data to provide to the dialog
     * @returns Mounted wrapper for ShowDetailsDialog
     */
    function mountDialog (stations = [createChargingStationData()]) {
      return mount(ShowDetailsDialog, {
        global: {
          provide: {
            [chargingStationsKey as symbol]: ref(stations),
          },
        },
        props: { chargingStationId: TEST_STATION_ID, hashId: TEST_HASH_ID },
      })
    }

    it('should render the title with the station id', () => {
      const wrapper = mountDialog()
      expect(wrapper.text()).toContain(`Show details — ${TEST_STATION_ID}`)
    })

    it('should render detail sections', () => {
      const wrapper = mountDialog()
      expect(wrapper.text()).toContain('General')
      expect(wrapper.text()).toContain('Station Info')
    })

    it('should render OCPP parameter rows from the configuration keys', () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      expect(wrapper.text()).toContain('HeartbeatInterval')
      expect(wrapper.text()).toContain('30')
    })

    it('should format OCPP readonly, reboot and missing value cells', () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([{ key: 'RebootKey', readonly: true, reboot: true }]),
      ])
      const row = wrapper
        .findAll('.station-details__table tbody tr')
        .find(tr => tr.find('th').text() === 'RebootKey')
      expect(row).toBeDefined()
      expect(row?.findAll('td').map(td => td.text())).toEqual([
        EMPTY_VALUE_PLACEHOLDER,
        'Yes',
        'Yes',
      ])
    })

    it('should render the empty message when no OCPP parameters are reported', () => {
      const wrapper = mountDialog([createStationWithConfigurationKeys([])])
      expect(wrapper.text()).toContain('No OCPP parameters reported')
    })

    it('should mask the supervision password', () => {
      const wrapper = mountDialog([
        createChargingStationData({
          stationInfo: createStationInfo({ supervisionPassword: 'super-secret' }),
        }),
      ])
      expect(wrapper.text()).not.toContain('super-secret')
      expect(wrapper.text()).toContain(MASKED_VALUE_PLACEHOLDER)
    })

    it('should give the OCPP parameters table an accessible name', () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      const labelledBy = wrapper.find('.station-details__table').attributes('aria-labelledby') ?? ''
      expect(labelledBy).not.toBe('')
      expect(wrapper.find(`#${labelledBy}`).exists()).toBe(true)
    })

    it('should give each detail section an accessible name pointing at its heading', () => {
      const wrapper = mountDialog()
      const lists = wrapper.findAll('.station-details__list')
      expect(lists.length).toBeGreaterThan(0)
      for (const list of lists) {
        const labelledBy = list.attributes('aria-labelledby') ?? ''
        expect(labelledBy).not.toBe('')
        expect(wrapper.find(`#${labelledBy}`).exists()).toBe(true)
      }
    })

    it('should render a not-found message when the station is absent', () => {
      const wrapper = mountDialog([])
      expect(wrapper.text()).toContain('Charging station not found')
    })

    it('should emit close when the Close button is clicked', async () => {
      const wrapper = mountDialog()
      await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
      expect(wrapper.emitted('close')).toHaveLength(1)
    })
  })

  describe('ChangeConfigurationDialog', () => {
    /**
     * @param stations - Charging station data to provide to the dialog
     * @returns Mounted wrapper for ChangeConfigurationDialog
     */
    function mountDialog (stations = [createChargingStationData()]) {
      return mount(ChangeConfigurationDialog, {
        global: {
          provide: {
            [chargingStationsKey as symbol]: ref(stations),
            [uiClientKey as symbol]: mockClient,
          },
        },
        props: { chargingStationId: TEST_STATION_ID, hashId: TEST_HASH_ID },
      })
    }

    it('should render the title with the station id', () => {
      const wrapper = mountDialog()
      expect(wrapper.text()).toContain(`Change configuration — ${TEST_STATION_ID}`)
    })

    it('should render a not-found message when the station is absent', () => {
      const wrapper = mountDialog([])
      expect(wrapper.text()).toContain('Charging station not found')
    })

    it('should render the empty message when no OCPP parameters are reported', () => {
      const wrapper = mountDialog([createStationWithConfigurationKeys([])])
      expect(wrapper.text()).toContain('No OCPP parameters reported')
    })

    it('should prefill inputs and disable read-only keys', () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
          { key: 'SecretKey', readonly: true, value: 'x' },
        ]),
      ])
      const editable = wrapper.find<HTMLInputElement>('[aria-label="Value for HeartbeatInterval"]')
      expect(editable.element.value).toBe('30')
      expect(editable.attributes('disabled')).toBeUndefined()
      expect(
        wrapper.find('[aria-label="Value for SecretKey"]').attributes('disabled')
      ).toBeDefined()
      expect(wrapper.find('[aria-label="Save SecretKey"]').attributes('disabled')).toBeDefined()
    })

    it('should call changeConfiguration on save', async () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      await wrapper.find('[aria-label="Value for HeartbeatInterval"]').setValue('45')
      await wrapper.find('[aria-label="Save HeartbeatInterval"]').trigger('click')
      await flushPromises()
      expect(mockClient.changeConfiguration).toHaveBeenCalledWith(
        TEST_HASH_ID,
        'HeartbeatInterval',
        '45'
      )
      expect(wrapper.text()).not.toContain('reboot required')
    })

    it('should render Yes/No cells for the readonly and reboot flags', () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'ReadonlyKey', readonly: true, reboot: false, value: '1' },
          { key: 'RebootKey', readonly: false, reboot: true, value: '2' },
        ]),
      ])
      const readonlyCells = wrapper.findAll('tbody tr')[0].findAll('td')
      expect(readonlyCells[1].text()).toBe('Yes')
      expect(readonlyCells[2].text()).toBe('No')
      const rebootCells = wrapper.findAll('tbody tr')[1].findAll('td')
      expect(rebootCells[1].text()).toBe('No')
      expect(rebootCells[2].text()).toBe('Yes')
    })

    it('should name the OCPP parameters table via its caption', () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      expect(wrapper.find('.change-configuration__table caption').text()).toBe('OCPP Parameters')
    })

    it('should mark the Save button busy while a change is in flight', async () => {
      // Promise.withResolvers is unavailable under this project's TS lib (@vue/tsconfig overrides
      // node24's es2024 lib -> TS2550), so a captured-resolver Promise is used instead.
      let resolveChange: () => void = () => undefined
      mockClient.changeConfiguration = vi.fn().mockReturnValue(
        new Promise<void>(resolve => {
          resolveChange = resolve
        })
      )
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      const save = wrapper.find('[aria-label="Save HeartbeatInterval"]')
      await save.trigger('click')
      await nextTick()
      expect(save.attributes('aria-busy')).toBe('true')
      resolveChange()
      await flushPromises()
      expect(save.attributes('aria-busy')).toBeUndefined()
    })

    it('should surface a reboot-required notice for reboot keys', async () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'RebootKey', readonly: false, reboot: true, value: '1' },
        ]),
      ])
      await wrapper.find('[aria-label="Save RebootKey"]').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain(
        "Configuration key 'RebootKey' set, reboot required to take effect"
      )
    })

    it('should surface a confirmation notice for a successful non-reboot save', async () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      await wrapper.find('[aria-label="Value for HeartbeatInterval"]').setValue('45')
      await wrapper.find('[aria-label="Save HeartbeatInterval"]').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain("Configuration key 'HeartbeatInterval' successfully set")
    })

    it('should not submit read-only keys', async () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([{ key: 'SecretKey', readonly: true, value: 'x' }]),
      ])
      await wrapper.find('[aria-label="Save SecretKey"]').trigger('click')
      await flushPromises()
      expect(mockClient.changeConfiguration).not.toHaveBeenCalled()
    })

    it('should show an in-dialog error when the backend rejects the change', async () => {
      mockClient.changeConfiguration = vi.fn().mockRejectedValue(new Error('boom'))
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      await wrapper.find('[aria-label="Save HeartbeatInterval"]').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain("Error at setting configuration key 'HeartbeatInterval'")
    })

    it('should surface both a reboot notice and another key failure', async () => {
      // Promise.withResolvers is unavailable under this project's TS lib, so a captured
      // resolver is used instead. The RebootKey save is left in flight while the FailKey
      // save rejects, so both outcomes land without either being cleared.
      let resolveReboot: () => void = () => undefined
      mockClient.changeConfiguration = vi.fn((hashId: string, key: string) => {
        if (key === 'RebootKey') {
          return new Promise<void>(resolve => {
            resolveReboot = resolve
          })
        }
        return Promise.reject(new Error('boom'))
      })
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'RebootKey', readonly: false, reboot: true, value: '1' },
          { key: 'FailKey', readonly: false, value: 'x' },
        ]),
      ])
      await wrapper.find('[aria-label="Save RebootKey"]').trigger('click')
      await wrapper.find('[aria-label="Save FailKey"]').trigger('click')
      await flushPromises()
      resolveReboot()
      await flushPromises()
      expect(wrapper.text()).toContain(
        "Configuration key 'RebootKey' set, reboot required to take effect"
      )
      expect(wrapper.text()).toContain("Error at setting configuration key 'FailKey'")
    })

    it('should emit close when the Close button is clicked', async () => {
      const wrapper = mountDialog()
      await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
      expect(wrapper.emitted('close')).toHaveLength(1)
    })

    it('should keep the status region mounted while empty, then update it in place', async () => {
      const wrapper = mountDialog([
        createStationWithConfigurationKeys([
          { key: 'HeartbeatInterval', readonly: false, value: '30' },
        ]),
      ])
      const region = wrapper.find('.modern-form__notice[role="status"]')
      expect(region.exists()).toBe(true)
      expect(region.element.matches(':empty')).toBe(true)

      await wrapper.find('[aria-label="Value for HeartbeatInterval"]').setValue('45')
      await wrapper.find('[aria-label="Save HeartbeatInterval"]').trigger('click')
      await flushPromises()

      const updatedRegion = wrapper.find('.modern-form__notice[role="status"]')
      expect(updatedRegion.exists()).toBe(true)
      expect(updatedRegion.element.matches(':empty')).toBe(false)
      expect(updatedRegion.text()).toContain('successfully set')
    })
  })

  describe.each([false, true])('Pending feedback with dialog closed: %s', closed => {
    // Deferred results exercise feedback before and after the dialog is dismissed.
    it.each([
      {
        action: 'addChargingStations',
        component: AddStationsDialog as Component,
        input: '#modern-add-template',
        message: 'Error at adding charging stations',
        value: 'template-A.json',
      },
      {
        action: 'authorize',
        component: AuthorizeDialog as Component,
        input: '#modern-auth-tag',
        message: 'Authorize failed: late failure',
        value: 'RFID',
      },
      {
        action: 'setSupervisionUrl',
        component: SetSupervisionUrlDialog as Component,
        input: '#modern-sup-url',
        message: 'Error at setting supervision url',
        value: 'wss://new.example.com',
      },
      {
        action: 'closeConnection',
        component: SetSupervisionUrlDialog as Component,
        input: '#modern-sup-url',
        message: 'Supervision URL saved, but reconnection failed',
        value: 'wss://new.example.com',
      },
      {
        action: 'openConnection',
        component: SetSupervisionUrlDialog as Component,
        input: '#modern-sup-url',
        message: 'Supervision URL saved, but reconnection failed',
        value: 'wss://new.example.com',
      },
      {
        action: 'authorize',
        component: StartTransactionDialog as Component,
        input: '#modern-tx-idtag',
        message: 'Error at authorizing RFID tag',
        value: 'RFID',
      },
      {
        action: 'startTransaction',
        component: StartTransactionDialog as Component,
        input: '#modern-tx-idtag',
        message: 'Error at starting transaction',
        value: 'RFID',
      },
      {
        action: 'changeConfiguration',
        component: ChangeConfigurationDialog as Component,
        input: '[aria-label="Value for RebootKey"]',
        message: "Error at setting configuration key 'RebootKey'",
        value: '2',
      },
    ] as const)('should preserve $action failure feedback: $message', async scenario => {
      // Arrange
      let rejectAction: (error: Error) => void = () => undefined
      mockClient[scenario.action].mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectAction = reject
        })
      )
      const wrapper = mount(scenario.component, {
        global: {
          provide: {
            [chargingStationsKey as symbol]: ref([
              {
                ...createStationWithConfigurationKeys([
                  { key: 'RebootKey', readonly: false, reboot: true, value: '1' },
                ]),
                started: true,
                supervisionUrl: `wss://host/${TEST_STATION_ID}`,
              },
            ]),
            [templatesKey as symbol]: ref(['template-A.json']),
            [uiClientKey as symbol]: mockClient,
          },
        },
        props: {
          chargingStationId: TEST_STATION_ID,
          connectorId: '1',
          hashId: TEST_HASH_ID,
        },
      })
      let unmounted = false
      try {
        await wrapper.find(scenario.input).setValue(scenario.value)

        // Act
        if (scenario.action === 'changeConfiguration') {
          await wrapper.find('[aria-label="Save RebootKey"]').trigger('click')
        } else {
          await wrapper.find('form').trigger('submit')
        }
        await flushPromises()

        // Assert: the action is pending without premature feedback.
        expect(mockClient[scenario.action]).toHaveBeenCalledTimes(1)
        expect(toastMock.error).not.toHaveBeenCalled()

        // Act: dismiss if requested, then complete the action with a failure.
        if (closed) {
          await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
          expect(wrapper.emitted('close')).toHaveLength(1)
          wrapper.unmount()
          unmounted = true
        }
        rejectAction(new Error('late failure'))
        await flushPromises()

        // Assert
        if (closed) {
          expect(toastMock.error).toHaveBeenCalledTimes(1)
          const renderedMessage = document.createElement('p')
          renderedMessage.innerHTML = String(toastMock.error.mock.calls[0][0])
          expect(renderedMessage.textContent).toBe(scenario.message)
        } else {
          expect(wrapper.find('[role="alert"]').text()).toContain(
            scenario.action === 'authorize' || scenario.action === 'startTransaction'
              ? 'late failure'
              : scenario.message
          )
          expect(toastMock.error).not.toHaveBeenCalled()
        }
        expect(toastMock.success).not.toHaveBeenCalled()
        if (scenario.component === StartTransactionDialog && scenario.action === 'authorize') {
          expect(mockClient.startTransaction).not.toHaveBeenCalled()
        }
      } finally {
        if (!unmounted) wrapper.unmount()
      }
    })

    it.each([false, true])(
      'should preserve configuration success feedback with reboot: %s',
      async reboot => {
        // Arrange
        let resolveAction: () => void = () => undefined
        mockClient.changeConfiguration.mockReturnValueOnce(
          new Promise<void>(resolve => {
            resolveAction = resolve
          })
        )
        const wrapper = mount(ChangeConfigurationDialog, {
          global: {
            provide: {
              [chargingStationsKey as symbol]: ref([
                createStationWithConfigurationKeys([
                  { key: 'SavedKey', readonly: false, reboot, value: '1' },
                ]),
              ]),
              [uiClientKey as symbol]: mockClient,
            },
          },
          props: { chargingStationId: TEST_STATION_ID, hashId: TEST_HASH_ID },
        })
        let unmounted = false
        try {
          // Act
          await wrapper.find('[aria-label="Save SavedKey"]').trigger('click')

          // Assert: the action starts before dismissal.
          expect(mockClient.changeConfiguration).toHaveBeenCalledTimes(1)

          // Act
          if (closed) {
            await wrapper.findAll('.stub-modal__foot button')[0].trigger('click')
            expect(wrapper.emitted('close')).toHaveLength(1)
            wrapper.unmount()
            unmounted = true
          }
          resolveAction()
          await flushPromises()

          // Assert
          const message = reboot
            ? "Configuration key 'SavedKey' set, reboot required to take effect"
            : "Configuration key 'SavedKey' successfully set"
          if (closed) {
            expect(toastMock.success).toHaveBeenCalledTimes(1)
            const renderedMessage = document.createElement('p')
            renderedMessage.innerHTML = String(toastMock.success.mock.calls[0][0])
            expect(renderedMessage.textContent).toBe(message)
          } else {
            expect(wrapper.find('[role="status"]').text()).toContain(message)
            expect(toastMock.success).not.toHaveBeenCalled()
          }
          expect(toastMock.error).not.toHaveBeenCalled()
        } finally {
          if (!unmounted) wrapper.unmount()
        }
      }
    )
  })

  describe('Native submission (attached mount)', () => {
    // Buttons are associated with their forms (type="submit" + form=) and the
    // click/submit path is the browser's native activation — these tests prove the
    // wiring on a mounted-to-document tree and that native validation blocks bad input.
    it('should submit an AddStations form on a happy-path button click', async () => {
      mockClient.listTemplates.mockResolvedValue({
        status: ResponseStatus.SUCCESS,
        templates: ['template-A.json'],
      })
      const wrapper = mount(AddStationsDialog, {
        attachTo: document.body,
        global: {
          provide: {
            [templatesKey as symbol]: ref(['template-A.json']),
            [uiClientKey as symbol]: mockClient,
          },
        },
      })
      try {
        await wrapper.find('#modern-add-template').setValue('template-A.json')
        await wrapper.find('.stub-modal__foot button[type="submit"]').trigger('click')
        await flushPromises()
        expect(mockClient.addChargingStations).toHaveBeenCalledWith(
          'template-A.json',
          1,
          expect.objectContaining({ supervisionUrls: undefined })
        )
        expect(wrapper.emitted('close')).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    })

    it('should block an out-of-range station count via native validation', async () => {
      mockClient.listTemplates.mockResolvedValue({
        status: ResponseStatus.SUCCESS,
        templates: ['template-A.json'],
      })
      const wrapper = mount(AddStationsDialog, {
        attachTo: document.body,
        global: {
          provide: {
            [templatesKey as symbol]: ref(['template-A.json']),
            [uiClientKey as symbol]: mockClient,
          },
        },
      })
      try {
        await wrapper.find('#modern-add-template').setValue('template-A.json')
        await wrapper.find('#modern-add-count').setValue('0')
        await wrapper.find('.stub-modal__foot button[type="submit"]').trigger('click')
        await flushPromises()
        expect(mockClient.addChargingStations).not.toHaveBeenCalled()
        expect(wrapper.emitted('close')).toBeUndefined()
      } finally {
        wrapper.unmount()
      }
    })

    it('should block an empty RFID tag via native validation', async () => {
      const wrapper = mount(AuthorizeDialog, {
        attachTo: document.body,
        global: { provide: { [uiClientKey as symbol]: mockClient } },
        props: { chargingStationId: TEST_STATION_ID, hashId: TEST_HASH_ID },
      })
      try {
        await wrapper.find('.stub-modal__foot button[type="submit"]').trigger('click')
        await flushPromises()
        expect(mockClient.authorize).not.toHaveBeenCalled()
        expect(wrapper.emitted('close')).toBeUndefined()
      } finally {
        wrapper.unmount()
      }
    })

    it('should block a malformed supervision URL via native validation', async () => {
      const wrapper = mount(SetSupervisionUrlDialog, {
        attachTo: document.body,
        global: {
          provide: {
            [chargingStationsKey as symbol]: ref([
              createChargingStationData({
                supervisionUrl: `wss://host/${TEST_STATION_ID}`,
              }),
            ]),
            [uiClientKey as symbol]: mockClient,
          },
        },
        props: { chargingStationId: TEST_STATION_ID, hashId: TEST_HASH_ID },
      })
      try {
        await wrapper.find('#modern-sup-url').setValue('not-a-url')
        await wrapper.find('.stub-modal__foot button[type="submit"]').trigger('click')
        await flushPromises()
        expect(mockClient.setSupervisionUrl).not.toHaveBeenCalled()
        expect(wrapper.emitted('close')).toBeUndefined()
      } finally {
        wrapper.unmount()
      }
    })

    it('should start a transaction on a happy-path button click', async () => {
      const wrapper = mount(StartTransactionDialog, {
        attachTo: document.body,
        global: { provide: { [uiClientKey as symbol]: mockClient } },
        props: { chargingStationId: TEST_STATION_ID, connectorId: '1', hashId: TEST_HASH_ID },
      })
      try {
        await wrapper.find('#modern-tx-idtag').setValue('RFID-01')
        await wrapper.find('.stub-modal__foot button[type="submit"]').trigger('click')
        await flushPromises()
        expect(mockClient.startTransaction).toHaveBeenCalledWith(
          TEST_HASH_ID,
          expect.objectContaining({ connectorId: 1, idTag: 'RFID-01' })
        )
      } finally {
        wrapper.unmount()
      }
    })

    it('should set connector status on a happy-path button click', async () => {
      const wrapper = mount(SetConnectorStatusDialog, {
        attachTo: document.body,
        global: { provide: { [uiClientKey as symbol]: mockClient } },
        props: { chargingStationId: 'CS001', connectorId: 1, hashId: 'station-hash' },
      })
      try {
        await wrapper
          .find('#modern-connector-status-select')
          .setValue(OCPP16ChargePointStatus.FAULTED)
        await wrapper.find('.stub-modal__foot button[type="submit"]').trigger('click')
        await flushPromises()
        expect(mockClient.setConnectorStatus).toHaveBeenCalledWith(
          'station-hash',
          1,
          OCPP16ChargePointStatus.FAULTED,
          undefined,
          undefined,
          OCPP16ChargePointErrorCode.NO_ERROR
        )
      } finally {
        wrapper.unmount()
      }
    })
  })
})
