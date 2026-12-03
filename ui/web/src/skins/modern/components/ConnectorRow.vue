<template>
  <div
    :class="[
      'modern-connector',
      { 'modern-connector--active': connector.transactionStarted === true },
    ]"
  >
    <SetConnectorStatusDialog
      v-if="showSetConnectorStatus"
      :charging-station-id="chargingStationId"
      :connector-id="connectorId"
      :current-error-code="connector.errorCode"
      :current-status="connector.status"
      :evse-id="evseId"
      :hash-id="hashId"
      :ocpp-version="ocppVersion"
      @close="showSetConnectorStatus = false"
    />
    <div class="modern-connector__gutter">
      <span class="modern-connector__id">
        {{ identifier }}
      </span>
      <button
        type="button"
        :class="['modern-connector__lock', { 'modern-connector__lock--on': effectiveLocked }]"
        :disabled="pending.lock || connector.transactionStarted === true"
        :title="lockTitle"
        :aria-label="lockTitle"
        :aria-pressed="effectiveLocked"
        @click="toggleLock"
      >
        <svg
          class="modern-connector__lock-icon"
          viewBox="0 0 24 24"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <rect
            x="3"
            y="11"
            width="18"
            height="11"
            rx="2"
          />
          <path
            v-if="effectiveLocked"
            d="M7 11V7a5 5 0 0 1 10 0v4"
          />
          <path
            v-else
            d="M7 11V7a5 5 0 0 1 9.9-1"
          />
        </svg>
      </button>
    </div>
    <div class="modern-connector__content">
      <div class="modern-connector__meta">
        <button
          type="button"
          :class="['modern-pill', 'modern-pill--editable', `modern-pill--${statusVariant}`]"
          :title="statusTooltip"
          :aria-label="`Connector status: ${connector.status ?? 'unknown'}. Click to change.`"
          aria-haspopup="dialog"
          @click="openSetConnectorStatus"
        >
          {{ connector.status ?? 'unknown' }}
          <svg
            viewBox="0 0 28 28"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            stroke-width="3"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
          </svg>
        </button>
        <StatePill
          v-if="connector.locked === true"
          variant="warn"
        >
          locked
        </StatePill>
        <StatePill
          v-if="atgStatus?.start === true"
          variant="ok"
        >
          ATG running
        </StatePill>
      </div>
      <div
        v-if="connector.transactionStarted === true"
        class="modern-connector__tx"
      >
        <span
          class="modern-connector__tx-dot"
          aria-hidden="true"
        />
        <table class="modern-connector__tx-table">
          <tbody>
            <tr>
              <th scope="row">
                Tx
              </th>
              <td>
                {{
                  typeof connector.transactionId === 'number'
                    ? `#${connector.transactionId}`
                    : connector.transactionId
                }}
              </td>
            </tr>
            <tr>
              <th scope="row">
                Energy
              </th>
              <td>{{ txEnergy }}</td>
            </tr>
            <tr v-if="connector.transactionIdTag != null">
              <th scope="row">
                Tag
              </th>
              <td>{{ connector.transactionIdTag }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="modern-connector__actions">
        <button
          v-if="connector.transactionStarted !== true"
          type="button"
          class="modern-icon-btn modern-icon-btn--primary modern-icon-btn--lg"
          title="Start transaction"
          aria-label="Start transaction"
          @click="openStartTransaction"
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            fill="currentColor"
          >
            <path d="M8 5v14l11-7z" />
          </svg>
        </button>
        <button
          v-else
          type="button"
          class="modern-icon-btn modern-icon-btn--danger modern-icon-btn--lg"
          :disabled="pending.stopTx"
          title="Stop transaction"
          aria-label="Stop transaction"
          @click="stopTransaction"
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            fill="currentColor"
          >
            <rect
              x="6"
              y="6"
              width="12"
              height="12"
              rx="1.5"
            />
          </svg>
        </button>
        <ActionButton
          variant="chip"
          :pending="pending.atg"
          @click="toggleAtg"
        >
          {{ atgStatus?.start === true ? 'Stop ATG' : 'Start ATG' }}
        </ActionButton>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  type ConnectorStatus,
  OCPP16ChargePointErrorCode,
  type OCPPVersion,
  type Status,
} from 'ui-common'
import { computed, ref } from 'vue'

import { WH_PER_KWH } from '@/core/index.js'
import { useConnectorActions } from '@/shared/composables/useConnectorActions.js'
import { getConnectorStatusVariant } from '@/shared/utils/index.js'

import ActionButton from './ActionButton.vue'
import SetConnectorStatusDialog from './dialogs/SetConnectorStatusDialog.vue'
import StatePill from './StatePill.vue'

const props = defineProps<{
  atgStatus?: Status
  chargingStationId: string
  connector: ConnectorStatus
  connectorId: number
  evseId?: number
  hashId: string
  ocppVersion?: OCPPVersion
}>()

const emit = defineEmits<{
  'open-start-tx': [
    data: {
      chargingStationId: string
      connectorId: string
      evseId?: number
      hashId: string
      ocppVersion?: OCPPVersion
    },
  ]
}>()

const {
  lockConnector,
  pending,
  startATG,
  stopATG,
  stopTransaction: doStopTransaction,
  unlockConnector,
} = useConnectorActions({
  connectorId: computed(() => props.connectorId),
  evseId: undefined,
  hashId: computed(() => props.hashId),
  ocppVersion: undefined,
})

const identifier = computed(() =>
  props.evseId != null
    ? `${String(props.evseId)}/${String(props.connectorId)}`
    : String(props.connectorId)
)

const showSetConnectorStatus = ref(false)

const statusVariant = computed(() => getConnectorStatusVariant(props.connector.status))

const statusTooltip = computed(() => {
  const status = props.connector.status ?? 'unknown'
  const errorCode = props.connector.errorCode
  if (errorCode != null && errorCode !== OCPP16ChargePointErrorCode.NO_ERROR) {
    return `${status} (${errorCode})`
  }
  return status
})

// Effectively locked when explicitly locked OR transaction active (physical lock engages).
const effectiveLocked = computed(
  () => props.connector.locked === true || props.connector.transactionStarted === true
)

const lockTitle = computed(() => {
  if (props.connector.transactionStarted === true) return 'Locked during transaction'
  return props.connector.locked === true ? 'Unlock connector' : 'Lock connector'
})

const txEnergy = computed(() => {
  const wh = props.connector.transactionEnergyActiveImportRegisterValue
  if (wh == null) return '—'
  if (wh >= WH_PER_KWH) return `${(wh / WH_PER_KWH).toFixed(2)} kWh`
  return `${String(Math.round(wh))} Wh`
})

const toggleLock = (): void => {
  if (props.connector.locked === true) {
    unlockConnector()
  } else {
    lockConnector()
  }
}

const toggleAtg = (): void => {
  if (props.atgStatus?.start === true) {
    stopATG()
  } else {
    startATG()
  }
}

const stopTransaction = (): void => {
  doStopTransaction(props.connector.transactionId, props.ocppVersion)
}

const openSetConnectorStatus = (): void => {
  showSetConnectorStatus.value = true
}

const openStartTransaction = (): void => {
  emit('open-start-tx', {
    chargingStationId: props.chargingStationId,
    connectorId: String(props.connectorId),
    evseId: props.evseId,
    hashId: props.hashId,
    ocppVersion: props.ocppVersion,
  })
}
</script>
