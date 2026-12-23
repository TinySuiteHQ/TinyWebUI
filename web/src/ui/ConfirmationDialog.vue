<script setup lang="ts">
import Modal from './Modal.vue';

defineProps<{ title: string, detail?: string, label: string, danger?: boolean }>();
const emit = defineEmits<{ close: [], confirm: [] }>();
</script>

<template>
  <Modal class="confirmation-dialog" labelledby="confirmationTitle" :title="title"
         :describedby="detail ? 'confirmationDetail' : undefined" @close="emit('close')">
    <form class="modal-body" @submit.prevent="emit('confirm')">
      <p v-if="detail" id="confirmationDetail">{{ detail }}</p>
      <slot />
      <div class="dialog-actions">
        <button type="button" class="confirmation-cancel" autofocus @click="emit('close')">Cancel</button>
        <button type="submit" class="primary" :class="{ 'danger-solid': danger }">{{ label }}</button>
      </div>
    </form>
  </Modal>
</template>
