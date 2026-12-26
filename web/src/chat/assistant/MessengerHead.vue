<script setup lang="ts">
/**
 * The top of a thread with an assistant: its face in the middle, acting out
 * what it is doing (thinking, looking around the web, typing, a hop when a
 * reply lands), its name under it and the same thing in words, and a button
 * that opens what it is (its prompt, tools, memory...) to read or change,
 * and one beside it for what the thread holds (media, files, links), as a
 * messenger's contact info has. Nothing else lives here: it is one persistent conversation, not a document
 * with a title. Whether the work behind each reply shows is a setting.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useChat } from '../../stores/chat.ts';
import { useAssistant } from '../../stores/assistant.ts';
import { useUi } from '../../stores/ui.ts';
import { moodOf, MOOD_STATUS } from '../../model/tiny_mood.ts';
import PersonaAvatar from './PersonaAvatar.vue';
import AssistantDialog from './AssistantDialog.vue';
import Icon from '../../ui/Icon.vue';

const chat = useChat();
const assistants = useAssistant();
const ui = useUi();
const happy = ref(false);
const editing = ref(false);
let calm: ReturnType<typeof setTimeout> | null = null;

// A reply that has just landed gets a hop, then it settles.
watch(() => chat.busy, (busy, was) => {
  if (busy || !was) return;
  happy.value = true;
  if (calm) clearTimeout(calm);
  calm = setTimeout(() => { happy.value = false; }, 900);
});
onBeforeUnmount(() => { if (calm) clearTimeout(calm); });

const mood = computed(() => (happy.value && !chat.busy ? 'happy' : moodOf(chat.model.cur, chat.busy)));
const current = computed(() => assistants.current);
const avatar = computed(() => current.value?.avatar ?? { kind: 'tiny' as const, color: 'slate' as const });
</script>

<template>
  <div class="panel-head chat-head messenger-head">
    <h2><button v-if="current" type="button" class="messenger-info messenger-identity"
                :title="`Settings for ${current.name}`" aria-haspopup="dialog" @click="editing = true">
      <PersonaAvatar class="messenger-face" :avatar="avatar" :mood="mood" />
      <span class="messenger-name">{{ assistants.name }}</span>
    </button><span v-else>{{ assistants.name }}</span></h2>
    <span class="messenger-status" aria-live="polite">{{ MOOD_STATUS[mood] }}</span>
    <div class="messenger-actions">
      <button id="threadSearchBtn" type="button" class="icon-btn" :class="{ on: ui.threadSearch }" title="Find in conversation" aria-label="Find in conversation"
              aria-controls="threadSearch" :aria-expanded="ui.threadSearch" @click="ui.threadSearch = !ui.threadSearch">
        <Icon name="search" />
      </button>
      <button id="threadMediaBtn" type="button" class="icon-btn" :class="{ on: ui.threadInfo }" title="Media, files and links" aria-label="Media, files and links"
              aria-controls="threadMedia" :aria-expanded="ui.threadInfo" @click="ui.threadInfo = !ui.threadInfo">
        <Icon name="paperclip" />
      </button>
    </div>
    <AssistantDialog v-if="editing && current" :id="current.id" @close="editing = false" @saved="editing = false" />
  </div>
</template>
