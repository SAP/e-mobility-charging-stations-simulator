<template>
  <Modal
    :title="`Start transaction — ${chargingStationId}`"
    @close="close"
  >
    <form
      id="modern-start-tx-form"
      ref="formEl"
      class="modern-form"
      @submit.prevent="submit"
    >
      <p class="modern-dialog__target-label">
        {{ targetLabel }}
      </p>
      <div class="modern-form__row">
        <label
          class="modern-form__label"
          for="modern-tx-idtag"
        >RFID / ID Tag</label>
        <input
          id="modern-tx-idtag"
          v-model.trim="formState.idTag"
          aria-describedby="modern-tx-hint"
          class="modern-form__input"
          type="text"
          autocomplete="off"
          placeholder="e.g. RFID-1234"
        >
        <span
          id="modern-tx-hint"
          class="modern-form__hint"
        >
          Tag used for authorization and transaction identification.
        </span>
      </div>
      <label class="modern-form__check">
        <input
          v-model="formState.authorizeIdTag"
          type="checkbox"
        >
        Authorize the RFID tag first
      </label>
      <div
        v-if="lastFailure != null"
        class="modern-form__error"
        role="alert"
      >
        <div class="modern-form__error-summary">
          <strong>{{
            errorStep === 'authorize'
              ? 'Authorize failed'
              : errorStep === 'startTransaction'
                ? 'Start transaction failed'
                : 'Status'
          }}</strong>
          <span>{{ lastFailure.summary }}</span>
        </div>
        <details
          v-if="lastFailure.payload != null"
          class="modern-form__error-details"
        >
          <summary>Response JSON</summary>
          <pre class="modern-form__error-json">{{ formattedPayload }}</pre>
        </details>
      </div>
    </form>
    <template #footer>
      <ActionButton
        variant="ghost"
        @click="close"
      >
        Cancel
      </ActionButton>
      <ActionButton
        variant="primary"
        type="submit"
        form="modern-start-tx-form"
        :pending="pending"
      >
        Start
      </ActionButton>
    </template>
  </Modal>
</template>

<script setup lang="ts">
import type { OCPPVersion } from 'ui-common'

import { computed, ref, watch } from 'vue'
import { useToast } from 'vue-toast-notification'

import { useFormAriaInvalid } from '@/shared/composables/useFormAriaInvalid.js'
import { useStartTxForm } from '@/shared/composables/useStartTxForm.js'

import { type FailureInfo, getFailureInfo } from '../../utils/errors.js'
import ActionButton from '../ActionButton.vue'
import Modal from '../ModernModal.vue'

const props = defineProps<{
  chargingStationId: string
  connectorId: string
  evseId?: number
  hashId: string
  ocppVersion?: OCPPVersion
}>()

const emit = defineEmits<{ close: [] }>()

const formEl = ref<HTMLFormElement | null>(null)
useFormAriaInvalid(formEl)
const $toast = useToast()

const lastFailure = ref<FailureInfo | null>(null)
const errorStep = ref<'authorize' | 'startTransaction' | null>(null)

const { formState, pending, submitForm } = useStartTxForm({
  connectorId: props.connectorId,
  evseId: props.evseId,
  hashId: props.hashId,
  ocppVersion: props.ocppVersion,
  options: {
    onError: (error: unknown, step?: 'authorize' | 'startTransaction') => {
      errorStep.value = step ?? null
      lastFailure.value = getFailureInfo(error)
    },
  },
})

const targetLabel = computed(() =>
  props.evseId != null
    ? `EVSE ${String(props.evseId)} / Connector ${props.connectorId}`
    : `Connector ${props.connectorId}`
)

const formattedPayload = computed(() =>
  lastFailure.value?.payload != null ? JSON.stringify(lastFailure.value.payload, null, 2) : ''
)

watch(
  formState,
  () => {
    lastFailure.value = null
    errorStep.value = null
  },
  { deep: true }
)

const close = (): void => {
  emit('close')
}

const submit = async (): Promise<void> => {
  if (pending.value) return
  lastFailure.value = null
  const success = await submitForm()
  if (success) {
    emit('close')
    $toast.success('Transaction successfully started')
  }
}
</script>
