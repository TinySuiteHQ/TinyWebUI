<script setup lang="ts">
/**
 * The sidebar's Assistants view, read like a messenger's conversations: each
 * assistant with its face, its name, the last thing said in the thread (or
 * what it is for, before there is a thread) and when, an unread mark, and
 * "typing…" while it writes. Newest first. New assistant sits at the top.
 */
import { computed } from 'vue';
import { useAssistant } from '../../stores/assistant.ts';
import { useChat } from '../../stores/chat.ts';
import { clock, dayKey, dayLabel } from '../../core/when.ts';
import type { AssistantListing } from '../../../../shared/api.ts';
import PersonaAvatar from './PersonaAvatar.vue';
import Icon from '../../ui/Icon.vue';

const emit = defineEmits<{ open: [id: string], create: [] }>();
const assistants = useAssistant();
const chat = useChat();

const active = (a: AssistantListing) => Boolean(a.chatId) && a.chatId === chat.chatId;
/** Today a clock time, otherwise the day, as a messenger lists them. */
const when = (at: number | null) => (at == null ? '' : dayKey(at) === dayKey(Date.now()) ? clock(at) : dayLabel(at));
const preview = (a: AssistantListing) => {
  if (!active(a) && a.chatId && chat.hasDraft(a.chatId)) return 'Draft';
  if (a.running && !active(a)) return 'typing…';
  if (a.last) return a.last.from === 'you' ? `You: ${a.last.text}` : a.last.text;
  return a.description || (a.chatId ? 'No messages yet' : 'Say hi');
};
const empty = computed(() => !assistants.ordered.length);

function onKey(e: KeyboardEvent, id: string) {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  emit('open', id);
}
</script>

<template>
  <div class="side-label">
    <span>Assistants</span>
    <button id="newAssistant" class="icon-btn" type="button" aria-label="New assistant" title="New assistant" @click="emit('create')"><Icon name="plus" /></button>
  </div>
  <div v-if="empty" class="empty">No assistants yet</div>
  <div v-for="a in assistants.ordered" :key="a.id" class="persona-row" :class="{ active: active(a), unread: a.unread }" role="button" tabindex="0"
       :aria-current="active(a) ? 'page' : undefined" :aria-label="`${a.name}${a.unread ? ', new message' : ''}`"
       @click="emit('open', a.id)" @keydown="onKey($event, a.id)">
    <PersonaAvatar class="persona-row-face" :avatar="a.avatar" :mood="a.running ? 'writing' : 'idle'" :still="!a.running" />
    <div class="persona-row-text">
      <div class="persona-row-top">
        <span class="persona-row-name">{{ a.name }}</span>
        <span v-if="a.shared && !a.builtin" class="persona-row-tag" title="Shared with everyone in this workspace">shared</span>
        <time v-if="a.last?.at" class="persona-row-when" :datetime="new Date(a.last.at).toISOString()">{{ when(a.last.at) }}</time>
      </div>
      <div class="persona-row-preview" :class="{ typing: a.running && !active(a) }">{{ preview(a) }}</div>
    </div>
    <span v-if="a.unread" class="unread persona-row-unread" aria-hidden="true" />
  </div>
</template>
