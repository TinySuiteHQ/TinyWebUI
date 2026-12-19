<script setup lang="ts">
/**
 * Why a turn failed, said for the person rather than the log: what happened,
 * what to check, and the ways out (ask again, the model's settings). What lay
 * underneath stays one click away, under Details. A stop the person asked
 * for is not a failure: it is one quiet line.
 */
import { computed } from 'vue';
import type { TurnError } from '../../model/turn_model.ts';
import { ERROR_KIND } from '../../../../shared/events.ts';
import { FEATURE } from '../../../../shared/features.ts';
import { useChat } from '../../stores/chat.ts';
import { useSession } from '../../stores/session.ts';
import { usePanels, PANEL } from '../../stores/panels.ts';
import Icon from '../../ui/Icon.vue';

const props = defineProps<{ error: TurnError, turnId: string }>();
const chat = useChat();
const session = useSession();
const panels = usePanels();

const stopped = computed(() => props.error.kind === ERROR_KIND.STOPPED);
const connection = computed(() => props.error.kind === ERROR_KIND.CONNECTION);
const canRetry = computed(() => !chat.busy && chat.failedQuestion(props.turnId) !== null);
const canSettings = computed(() => connection.value && session.can(FEATURE.SETTINGS));
</script>

<template>
  <p v-if="stopped" class="turn-stopped">{{ error.text }}</p>
  <div v-else class="turn-error" role="alert">
    <p class="turn-error-title">{{ error.text }}</p>
    <p v-if="connection" class="turn-error-hint">Check that the model's server is running and its address is right.</p>
    <div v-if="canRetry || canSettings" class="turn-error-actions">
      <button v-if="canRetry" type="button" class="primary" @click="chat.retryFailed(turnId)">
        <Icon name="retry" size="1rem" /> Try again</button>
      <button v-if="canSettings" type="button" @click="panels.openPanel(PANEL.MODELS)">Model settings</button>
    </div>
    <details v-if="error.detail" class="turn-error-detail">
      <summary>Details</summary>
      <pre>{{ error.detail }}</pre>
    </details>
  </div>
</template>
