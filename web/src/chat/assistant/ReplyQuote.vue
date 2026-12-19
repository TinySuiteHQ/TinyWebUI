<script setup lang="ts">
/** The earlier message a message answers, quoted above it; a click scrolls to it. */
import { useAssistant } from '../../stores/assistant.ts';
import type { ReplyRef } from '../../../../shared/assistant.ts';
const assistants = useAssistant();

const props = defineProps<{ reply: ReplyRef }>();

function jump() {
  const part = props.reply.to === 'assistant' ? 'answer' : 'question';
  const el = document.querySelector<HTMLElement>(`[data-seq="${props.reply.seq}"][data-part="${part}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1200);
}
</script>

<template>
  <button type="button" class="reply-quote" :title="'Go to that message'" @click="jump">
    <span class="reply-who">{{ reply.to === 'assistant' ? assistants.name : 'You' }}</span>
    <span class="reply-text">{{ reply.quote }}</span>
  </button>
</template>
