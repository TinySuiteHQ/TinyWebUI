<script setup lang="ts">
/** The earlier message a message answers, quoted above it; a click scrolls to it. */
import { useAssistant } from '../../stores/assistant.ts';
import type { ReplyRef } from '../../../../shared/assistant.ts';
import { showStoredItem } from './thread_navigation.ts';
const assistants = useAssistant();

const props = defineProps<{ reply: ReplyRef }>();

async function jump() {
  await showStoredItem(props.reply.seq, props.reply.to === 'assistant');
}
</script>

<template>
  <button type="button" class="reply-quote" :title="'Go to that message'" @click="jump">
    <span class="reply-who">{{ reply.to === 'assistant' ? assistants.name : 'You' }}</span>
    <span class="reply-text">{{ reply.quote }}</span>
  </button>
</template>
