<template>
  <Modal
    title="Add charging stations"
    @close="close"
  >
    <form
      id="modern-add-form"
      ref="formEl"
      class="modern-form"
      @submit.prevent="submit"
    >
      <div class="modern-form__row">
        <label
          class="modern-form__label"
          for="modern-add-template"
        >Template <span
          aria-hidden="true"
          class="modern-form__required"
        >*</span></label>
        <select
          id="modern-add-template"
          v-model="formState.template"
          class="modern-form__select"
          required
          data-error="modern-add-template-error"
        >
          <option
            disabled
            value=""
          >
            — select a template —
          </option>
          <option
            v-for="t in templates"
            :key="t"
            :value="t"
          >
            {{ t }}
          </option>
        </select>
        <span
          id="modern-add-template-error"
          class="modern-form__error-msg"
        >
          Select a template.
        </span>
      </div>
      <div class="modern-form__row">
        <label
          class="modern-form__label"
          for="modern-add-count"
        >Number of stations <span
          aria-hidden="true"
          class="modern-form__required"
        >*</span></label>
        <input
          id="modern-add-count"
          v-model.number="formState.numberOfStations"
          class="modern-form__input"
          :max="MAX_STATIONS_PER_ADD"
          min="1"
          type="number"
          required
          data-error="modern-add-count-error"
        >
        <span
          id="modern-add-count-error"
          class="modern-form__error-msg"
        >
          Enter a number between 1 and {{ MAX_STATIONS_PER_ADD }}.
        </span>
      </div>
      <fieldset class="modern-form__row modern-form__fieldset">
        <legend class="modern-form__label">
          Naming
        </legend>
        <label
          class="modern-form__label"
          for="modern-add-basename"
        >Base name</label>
        <input
          id="modern-add-basename"
          v-model.trim="formState.baseName"
          class="modern-form__input"
          type="text"
          placeholder="Base name (defaults to template name)"
        >
        <label class="modern-form__check">
          <input
            v-model="formState.fixedName"
            type="checkbox"
          >
          Fixed name (base name is full station name)
        </label>
      </fieldset>
      <fieldset class="modern-form__row modern-form__fieldset">
        <legend class="modern-form__label">
          Supervision
        </legend>
        <label
          class="modern-form__label"
          for="modern-add-url"
        >URL</label>
        <input
          id="modern-add-url"
          v-model.trim="formState.supervisionUrl"
          aria-describedby="modern-add-sup-hint"
          class="modern-form__input"
          type="url"
          placeholder="wss://..."
          data-error="modern-add-url-error"
        >
        <span
          id="modern-add-url-error"
          class="modern-form__error-msg"
        >
          Please enter a valid URL (e.g. wss://...).
        </span>
        <label
          class="modern-form__label"
          for="modern-add-user"
        >Username</label>
        <input
          id="modern-add-user"
          v-model.trim="formState.supervisionUser"
          aria-describedby="modern-add-sup-hint"
          class="modern-form__input"
          type="text"
          placeholder="Username"
        >
        <label
          class="modern-form__label"
          for="modern-add-pass"
        >Password</label>
        <input
          id="modern-add-pass"
          v-model="formState.supervisionPassword"
          aria-describedby="modern-add-sup-hint"
          class="modern-form__input"
          type="password"
          placeholder="Password"
        >
        <span
          id="modern-add-sup-hint"
          class="modern-form__hint"
        >
          Leave blank to use the template's defaults. Any value entered overrides them.
        </span>
      </fieldset>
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
      <div class="modern-form__row">
        <label class="modern-form__check">
          <input
            v-model="formState.autoStart"
            type="checkbox"
          >
          Auto-start the new stations
        </label>
        <label class="modern-form__check">
          <input
            v-model="formState.persistentConfiguration"
            type="checkbox"
          >
          Persistent configuration
        </label>
        <label class="modern-form__check">
          <input
            v-model="formState.ocppStrictCompliance"
            type="checkbox"
          >
          OCPP strict compliance
        </label>
        <label class="modern-form__check">
          <input
            v-model="formState.enableStatistics"
            type="checkbox"
          >
          Performance statistics
        </label>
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
        form="modern-add-form"
        :pending="pending"
      >
        Add
      </ActionButton>
    </template>
  </Modal>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useToast } from 'vue-toast-notification'

import { MAX_STATIONS_PER_ADD } from '@/core/index.js'
import { useAddStationsForm } from '@/shared/composables/useAddStationsForm.js'
import { useFormAriaInvalid } from '@/shared/composables/useFormAriaInvalid.js'

import ActionButton from '../ActionButton.vue'
import Modal from '../ModernModal.vue'

const emit = defineEmits<{ close: [] }>()

const formEl = ref<HTMLFormElement | null>(null)
useFormAriaInvalid(formEl)
const $toast = useToast()

const { error, formState, pending, submitForm, templates } = useAddStationsForm()

const close = (): void => {
  emit('close')
}

const submit = async (): Promise<void> => {
  if (pending.value) return
  const success = await submitForm()
  if (success) {
    close()
    $toast.success('Charging stations successfully added')
  }
}
</script>
