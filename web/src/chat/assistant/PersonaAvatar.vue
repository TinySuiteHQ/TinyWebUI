<script setup lang="ts">
/**
 * An assistant's face: Tiny's bunny (in the assistant's colour), an emoji, or
 * a picture, in a round tile of its colour. `mood` acts out what it is doing
 * (the bunny with its eyes, the others with a bob or a hop), `still` draws it
 * at rest, and reduced motion stills it everywhere. Its size is its box's.
 */
import type { AssistantAvatar } from '../../../../shared/assistant.ts';
import type { TinyMood } from '../../model/tiny_mood.ts';
import TinyAvatar from './TinyAvatar.vue';

withDefaults(defineProps<{ avatar: AssistantAvatar, mood?: TinyMood, still?: boolean }>(), { mood: 'idle', still: false });
</script>

<template>
  <TinyAvatar v-if="avatar.kind === 'tiny'" :class="`persona-c-${avatar.color || 'slate'}`" :mood="mood" :still="still" />
  <span v-else class="persona" :class="[`persona-c-${avatar.color || 'slate'}`, `persona-${mood}`, { 'persona-still': still }]" aria-hidden="true">
    <img v-if="avatar.kind === 'image' && avatar.image" :src="avatar.image" alt="">
    <span v-else class="persona-emoji">{{ avatar.emoji || '🤖' }}</span>
  </span>
</template>
