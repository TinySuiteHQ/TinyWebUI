<script setup lang="ts">
import { computed, nextTick, watch } from 'vue';
import { useChat } from '../stores/chat.ts';
import Transcript from './transcript/Transcript.vue';
import ChatDocs from './transcript/ChatDocs.vue';
import Outline from './transcript/Outline.vue';
import EmptyState from './transcript/EmptyState.vue';
import TaskCard from './composer/TaskCard.vue';
import Composer from './composer/Composer.vue';
import MessengerHead from './assistant/MessengerHead.vue';

import ThreadSearch from './assistant/ThreadSearch.vue';
import { useUi } from '../stores/ui.ts';

const ui = useUi();
function closeSearch() {
  ui.threadSearch = false;
  nextTick(() => document.getElementById('threadSearchBtn')?.focus());
}
const chat = useChat();
watch(() => chat.chatId, () => { ui.threadSearch = false; ui.threadInfo = false; });
// The same title bar as Files and MCP, so the transcript has an edge to scroll under.
const title = computed(() => chat.model.chat.title || 'New chat');
</script>

<template>
  <MessengerHead v-if="chat.messenger" />
  <div v-else-if="!chat.empty" class="panel-head chat-head"><h2 :title="title">{{ title }}</h2></div>
  <ThreadSearch v-if="chat.messenger && ui.threadSearch" @close="closeSearch" />
  <Transcript />
  <!-- An assistant thread keeps what it holds behind its head's button (ThreadMedia), as a messenger does. -->
  <ChatDocs v-if="!chat.messenger" />
  <Outline />
  <EmptyState v-if="chat.empty && !chat.messenger" />
  <footer>
    <TaskCard />
    <Composer />
  </footer>
</template>
