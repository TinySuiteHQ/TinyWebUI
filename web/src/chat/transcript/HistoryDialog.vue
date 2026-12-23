<script setup lang="ts">
import { computed, ref } from 'vue';
import { useChat, type HistoryAction } from '../../stores/chat.ts';
import { tally } from '../../model/turn_model.ts';
import ConfirmationDialog from '../../ui/ConfirmationDialog.vue';

const props = defineProps<{ action: HistoryAction }>();
const chat = useChat();
const withFiles = ref(true);

const view = computed(() => {
  const { action } = props;
  const items = chat.model.items;
  const index = items.findIndex((item) => item.id === action.itemId);
  const later = tally(items.slice(index + 1));
  const count = later.questions + later.answers;
  const subsequent = count ? `This also removes ${count} later ${count === 1 ? 'message' : 'messages'}.` : '';
  switch (action.kind) {
    case 'fork':
      return {
        title: 'Branch conversation',
        detail: action.at === 'question'
          ? 'Start a new chat at this message. You can retry it in the branch.'
          : 'Start a new chat from this reply. The original conversation stays unchanged.',
        label: 'Create branch',
        danger: false
      };
    case 'edit-question':
    case 'retry':
      return {
        title: action.kind === 'retry' ? 'Retry this message?' : 'Send edited message?',
        detail: subsequent || 'This replaces the work already done for this message.',
        label: action.kind === 'retry' ? 'Retry' : 'Send edited message',
        danger: true
      };
    default:
      return {
        title: action.kind === 'delete-question' ? 'Delete this message?' : 'Delete this reply?',
        detail: [subsequent, "This can't be undone."].filter(Boolean).join(' '),
        label: 'Delete',
        danger: true
      };
  }
});
</script>

<template>
  <ConfirmationDialog id="historyDialog" v-bind="view" @close="chat.cancelAction()"
                      @confirm="chat.confirmAction({ withFiles: action.kind === 'fork' && withFiles })">
    <label v-if="action.kind === 'fork'" class="confirmation-option">
      <input v-model="withFiles" type="checkbox">
      Include attachments
    </label>
  </ConfirmationDialog>
</template>
