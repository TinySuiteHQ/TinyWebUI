<script setup lang="ts">
/**
 * The top of the chat with Tiny: Tiny in the middle, acting out what they are
 * doing (thinking, looking around the web, typing, a hop when a reply lands),
 * their name under them and the same thing in words. Nothing else lives
 * here: it is one persistent conversation, not a document with a title.
 * Whether the work behind each reply shows is a setting (Settings → Appearance).
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useChat } from '../../stores/chat.ts';
import { ASSISTANT_NAME } from '../../../../shared/assistant.ts';
import { moodOf, MOOD_STATUS } from '../../model/tiny_mood.ts';
import TinyAvatar from './TinyAvatar.vue';

const chat = useChat();
const happy = ref(false);
let calm: ReturnType<typeof setTimeout> | null = null;

// A reply that has just landed gets a hop, then Tiny settles.
watch(() => chat.busy, (busy, was) => {
  if (busy || !was) return;
  happy.value = true;
  if (calm) clearTimeout(calm);
  calm = setTimeout(() => { happy.value = false; }, 900);
});
onBeforeUnmount(() => { if (calm) clearTimeout(calm); });

const mood = computed(() => (happy.value && !chat.busy ? 'happy' : moodOf(chat.model.cur, chat.busy)));
</script>

<template>
  <div class="panel-head chat-head messenger-head">
    <TinyAvatar class="messenger-face" :mood="mood" />
    <h2>{{ ASSISTANT_NAME }}</h2>
    <span class="messenger-status" aria-live="polite">{{ MOOD_STATUS[mood] }}</span>
  </div>
</template>
