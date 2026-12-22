<script setup lang="ts">
/** The earlier message a message answers, quoted above it; a click scrolls to it. */
import { useAssistant } from '../../stores/assistant.ts';
import type { ReplyRef } from '../../../../shared/assistant.ts';
import { useChat } from '../../stores/chat.ts';
import { questionSeqs } from '../../model/turn_model.ts';
import { revealThreadItem, showMessage } from './thread_navigation.ts';
const assistants = useAssistant();

const props = defineProps<{ reply: ReplyRef }>();

async function jump() {
  const chat = useChat();
  const seqs = questionSeqs(chat.model);
  const target = chat.model.items.find((item) => item.kind === (props.reply.to === 'assistant' ? 'turn' : 'user')
    && seqs.get(item.id) === props.reply.seq);
  if (target) await revealThreadItem(target.id);
  const part = props.reply.to === 'assistant' ? 'answer' : 'question';
  showMessage((node) => node.dataset.seq === String(props.reply.seq) && node.dataset.part === part);
}
</script>

<template>
  <button type="button" class="reply-quote" :title="'Go to that message'" @click="jump">
    <span class="reply-who">{{ reply.to === 'assistant' ? assistants.name : 'You' }}</span>
    <span class="reply-text">{{ reply.quote }}</span>
  </button>
</template>
