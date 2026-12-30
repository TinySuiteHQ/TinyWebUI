<script setup lang="ts">
/**
 * An assistant's face: Tiny's bunny (in the assistant's colour), an emoji, or
 * a picture, in a round tile of its colour. `mood` acts out what it is doing
 * (the bunny with its eyes, the others with a bob or a hop), `still` draws it
 * at rest, and reduced motion stills it everywhere. Its size is its box's.
 */
import { computed } from 'vue';
import { isCustomColor, type AssistantAvatar } from '../../../../shared/assistant.ts';
import type { TinyMood } from '../../model/tiny_mood.ts';
import TinyAvatar from './TinyAvatar.vue';

const props = withDefaults(defineProps<{ avatar: AssistantAvatar, mood?: TinyMood, still?: boolean }>(), { mood: 'idle', still: false });

const tint = computed(() => {
  const color = props.avatar.color || 'slate';
  if (!isCustomColor(color)) return { class: `persona-c-${color}`, style: undefined };
  // White eyes are lost on a light bunny, which no palette colour is.
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)) as [number, number, number];
  const light = (0.299 * r + 0.587 * g + 0.114 * b) > 185;
  return { class: 'persona-c-custom', style: { '--persona': color, ...(light ? { '--tiny-eyes': '#26272b' } : {}) } };
});
</script>

<template>
  <TinyAvatar v-if="avatar.kind === 'tiny'" :class="tint.class" :style="tint.style" :mood="mood" :still="still" />
  <span v-else class="persona" :style="tint.style" :class="[tint.class, `persona-${mood}`, { 'persona-still': still }]" aria-hidden="true">
    <img v-if="avatar.kind === 'image' && avatar.image" :src="avatar.image" alt="">
    <span v-else class="persona-emoji">{{ avatar.emoji || '🤖' }}</span>
  </span>
</template>
