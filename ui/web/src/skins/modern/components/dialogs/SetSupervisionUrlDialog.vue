<template>
  <Modal
    :title="`Supervision URL — ${chargingStationId}`"
    @close="close"
  >
    <form
      id="modern-set-url-form"
      ref="formEl"
      class="modern-form"
      @submit.prevent="submit"
    >
      <div class="modern-form__row">
        <label
          class="modern-form__label"
          for="modern-sup-url"
        >Supervision URL <span
          aria-hidden="true"
          class="modern-form__required"
        >*</span></label>
        <input
          id="modern-sup-url"
          v-model.trim="formState.supervisionUrl"
          class="modern-form__input"
          type="url"
          placeholder="wss://..."
          required
          data-error="modern-sup-url-error"
        >
        <span
          id="modern-sup-url-error"
          class="modern-form__error-msg"
        >
          Please enter a valid supervision URL (e.g. wss://...).
        </span>
      </div>
      <div class="modern-form__row">
        <label
          class="modern-form__label"
          for="modern-sup-user"
        >Username</label>
        <input
          id="modern-sup-user"
          v-model.trim="formState.supervisionUser"
          aria-describedby="modern-sup-cred-hint"
          class="modern-form__input"
          type="text"
          placeholder="Username"
        >
      </div>
      <div class="modern-form__row">
        <label
          class="modern-form__label"
          for="modern-sup-pass"
        >Password</label>
        <input
          id="modern-sup-pass"
          v-model="formState.supervisionPassword"
          aria-describedby="modern-sup-cred-hint"
          class="modern-form__input"
          type="password"
          placeholder="Password"
        >
        <span
          id="modern-sup-cred-hint"
          class="modern-form__hint"
        >
          Unchanged credentials are kept as they are. Clear a field to remove the stored value. The
          username must not contain &quot;:&quot; (RFC 7617).
        </span>
      </div>
      <label class="modern-form__check">
        <input
          v-model="reconnect"
          type="checkbox"
          aria-describedby="modern-sup-reconnect-hint"
        >
        Reconnect after saving
      </label>
      <span
        id="modern-sup-reconnect-hint"
        class="modern-form__hint"
      >
        New credentials only take effect on the next CSMS connection. Leave this checked to drop
        &amp; reopen the existing connection.
      </span>
      <div
        v-if="error != null"
        class="modern-form__error"
        role="alert"
      >
        <div class="modern-form__error-summary">
          <strong>Error</strong>
          <span>{{ error }}</span>
        </div>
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
        form="modern-set-url-form"
        :pending="pending"
      >
        Save
      </ActionButton>
    </template>
  </Modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useToast } from 'vue-toast-notification'

import { useChargingStations, useUIClient } from '@/core/index.js'
import { useFormAriaInvalid } from '@/shared/composables/useFormAriaInvalid.js'
import { useLateFeedback } from '@/shared/composables/useLateFeedback.js'
import { useSetUrlForm } from '@/shared/composables/useSetUrlForm.js'
import { stripStationId } from '@/shared/utils/index.js'

import ActionButton from '../ActionButton.vue'
import Modal from '../ModernModal.vue'

const props = defineProps<{
  chargingStationId: string
  hashId: string
}>()

const emit = defineEmits<{ close: [] }>()

const formEl = ref<HTMLFormElement | null>(null)
useFormAriaInvalid(formEl)
const $toast = useToast()
const lateFeedback = useLateFeedback()

const $uiClient = useUIClient()
const $chargingStations = useChargingStations()

const reconnect = ref(true)

const currentStation = computed(() =>
  $chargingStations.value.find(station => station.stationInfo.hashId === props.hashId)
)

// Omit unchanged credentials so URL-only edits preserve inherited usernames
// containing ":" that the server would reject if resubmitted.
const { error, formState, pending, resetForm, submitForm } = useSetUrlForm(
  props.hashId,
  props.chargingStationId,
  computed(() => ({
    supervisionPassword: currentStation.value?.stationInfo.supervisionPassword,
    supervisionUser: currentStation.value?.stationInfo.supervisionUser,
  }))
)

watch(
  currentStation,
  station => {
    if (station != null) {
      formState.value.supervisionUrl = stripStationId(
        station.supervisionUrl,
        station.stationInfo.chargingStationId
      )
      formState.value.supervisionUser = station.stationInfo.supervisionUser ?? ''
      formState.value.supervisionPassword = station.stationInfo.supervisionPassword ?? ''
    }
  },
  { immediate: true }
)

const close = (): void => {
  emit('close')
}

const submit = async (): Promise<void> => {
  if (pending.value) return
  try {
    const success = await submitForm()
    if (!success) return
    try {
      if (reconnect.value && currentStation.value?.started === true) {
        await $uiClient.closeConnection(props.hashId)
        await $uiClient.openConnection(props.hashId)
      }
    } catch (reconnectError: unknown) {
      console.error('Error reconnecting after setting supervision URL:', reconnectError)
      // The URL was saved but reconnection failed - surface a distinct partial-success error and stay open
      error.value = 'Supervision URL saved, but reconnection failed'
      lateFeedback.error(error.value)
      return
    }
    // Reset the draft only after the whole flow succeeded: after a reconnect
    // failure the dialog stays open with the draft intact for a retry.
    resetForm()
    close()
    $toast.success('Supervision url successfully set')
  } catch {
    // submitForm handles its own errors via in-dialog feedback
  }
}
</script>
