<script setup lang="ts">
/**
 * A tool call held for the person's approval, inline in the turn rather than
 * inside the activity: the run is waiting on it. The buttons stay (locked)
 * until the server confirms with approval_done, so every tab watching the run
 * settles together.
 */
import { ref } from 'vue';
import type { Approval, ToolStep } from '../../model/turn_model.ts';
import { FEATURE } from '../../../../shared/features.ts';
import { useSession } from '../../stores/session.ts';
import { useChat } from '../../stores/chat.ts';

const props = defineProps<{ pending: Approval, step?: ToolStep }>();
const chat = useChat();
const session = useSession();
const locked = ref(false);

async function decide(decision: 'allow' | 'always' | 'deny') {
  locked.value = true;
  try { await chat.approve(props.pending.callId, decision); } catch (err) {
    locked.value = false;
    chat.addError(err.message);
  }
}
const short = (name: string) => name.replace(/^[^_]+__/, '');
</script>

<template>
  <div class="prompt-card approval" role="group" :aria-label="`Approve ${short(pending.name)}`">
    <div class="prompt-head">
      <span class="prompt-kicker">Needs your approval</span>
      <span class="prompt-title"><code>{{ short(pending.name) }}</code> wants to run</span>
    </div>
    <div v-if="pending.image" class="image-approval">
      <strong>{{ pending.image.model }} · {{ pending.image.host }}</strong>
      <div class="msg-images"><img v-for="(url,i) in pending.image.sources" :key="i" :src="url" :alt="'Source ' + (i+1)" class="msg-image-thumb"></div>
      <p>{{ pending.image.prompt }}</p>
      <small>{{ Object.entries(pending.image.options).filter(([,v]) => v).map(([k,v]) => v === true ? k : v).join(' · ') }} This request may incur a charge.</small>
    </div>
    <details v-else-if="step" class="prompt-args">
      <summary>{{ step.arg || 'arguments' }}</summary>
      <pre>{{ step.args }}</pre>
    </details>
    <div class="prompt-actions">
      <button type="button" class="primary" :disabled="locked" @click="decide('allow')">Allow</button>
      <button v-if="pending.allowAlways !== false && session.me?.isAdmin && session.can(FEATURE.TOOLS)" type="button" :disabled="locked" @click="decide('always')">Always allow this tool</button>
      <button type="button" class="quiet" :disabled="locked" @click="decide('deny')">Deny</button>
    </div>
  </div>
</template>
