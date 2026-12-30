<script setup lang="ts">
import { ref } from 'vue';
import { useAttachments } from '../../stores/attachments.ts';
import { useChat } from '../../stores/chat.ts';
import { useChatTools } from '../../stores/tools.ts';
import { useViewer } from '../../stores/viewer.ts';
import { api } from '../../core/api.ts';

const props = defineProps<{ src: string; name: string; again?: boolean }>();
const tools = useChatTools();
const chat = useChat();
const attachments = useAttachments();
const viewer = useViewer();
const busy = ref(false);

async function edit() {
  const id = chat.chatId;
  const { src, name } = props;
  busy.value = true;
  try {
    const blob = src.startsWith('data:image/')
      ? new Blob([Uint8Array.from(atob(src.split(',')[1] ?? ''), c => c.charCodeAt(0))], { type: src.slice(5,src.indexOf(';')) })
      : await api.blob(src);
    if (chat.chatId !== id || !tools.imageEditor || props.src !== src) return;
    const problem = attachments.stage(new File([blob],name,{ type: blob.type }),'compose',true);
    if (problem) throw new Error(problem);
    viewer.close();
    chat.focusTick++;
  } catch (error) {
    if (chat.chatId === id) chat.addError(error.message);
  } finally { busy.value = false; }
}
</script>

<template>
  <button v-if="tools.imageEditor" class="link edit-picture" type="button" :disabled="busy" @click="edit">
    {{ busy ? 'Preparing…' : again ? 'Edit again' : 'Edit image' }}
  </button>
</template>
