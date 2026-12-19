<script setup lang="ts">
/**
 * A fresh chat: one line, and the composer centred under it. The line asks
 * the question the placeholder would otherwise repeat; with a name it is a
 * greeting instead. Started in a folder, it says which.
 */
import { computed } from 'vue';
import { useSession } from '../../stores/session.ts';
import { useChat } from '../../stores/chat.ts';
import { useChats } from '../../stores/chats.ts';
import Icon from '../../ui/Icon.vue';

const session = useSession();
const chat = useChat();
const chats = useChats();
const hour = new Date().getHours();
const greeting = computed(() => {
  const name = session.me.user?.name?.split(/\s+/)[0];
  if (!name) return 'What’s on your mind?';
  const part = hour < 5 ? 'Up late' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  return `${part}, ${name}`;
});
const folder = computed(() => (chat.draftFolder && chats.folders.includes(chat.draftFolder) ? chat.draftFolder : null));
</script>

<template>
  <div id="hello">
    <h2>{{ greeting }}</h2>
    <div v-if="folder" class="hello-folder">
      <span class="hello-folder-name"><Icon name="folder" size=".95rem" />{{ folder }}</span>
      <span>{{ chats.prompts[folder] ? 'This chat goes in this folder and follows its instructions.' : 'This chat goes in this folder.' }}</span>
    </div>
  </div>
</template>
