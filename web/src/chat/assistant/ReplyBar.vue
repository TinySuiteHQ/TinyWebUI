<script setup lang="ts">
/** Over the composer while a reply is being written: what it answers, and the × that drops it. */
import { useAssistant } from '../../stores/assistant.ts';
import { useChat } from '../../stores/chat.ts';
import Icon from '../../ui/Icon.vue';
const assistants = useAssistant();

const chat = useChat();
</script>

<template>
  <div v-if="chat.replyTo" class="reply-bar">
    <Icon name="reply" size="1rem" />
    <span class="reply-bar-text">
      <span class="reply-who">Replying to {{ chat.replyTo.to === 'assistant' ? assistants.name : 'yourself' }}</span>
      <span class="reply-text">{{ chat.replyTo.quote }}</span>
    </span>
    <button type="button" class="icon-btn" aria-label="Cancel reply" title="Cancel reply" @click="chat.replyTo = null"><Icon name="x" size="1rem" /></button>
  </div>
</template>
