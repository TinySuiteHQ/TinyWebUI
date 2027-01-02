<script setup lang="ts">
/**
 * Chat behaviour: the date the model is told, how long its questions wait,
 * whether it reports progress as it works, and how long chats are trimmed. Ordered by how often each is changed: the
 * history limits first, the per-result character limits after.
 */
import { IMAGE_APPROVALS } from '../../../../shared/image_models.ts';
import { computed } from 'vue';
import { useChat } from '../../stores/chat.ts';
import { useSession } from '../../stores/session.ts';
import { PANEL } from '../../stores/panels.ts';
import { usePanel } from '../usePanel.ts';
import { useSettingsDraft } from './draft_store.ts';
import SettingsHead from './SettingsHead.vue';
import SaveBar from './SaveBar.vue';

const approvals: Record<typeof IMAGE_APPROVALS[number], string> = {
  all: 'Every request', edits: 'Edits only', auto: 'Allow automatically'
};
const store = useSettingsDraft();
const draft = computed(() => store.draft);
const { locked } = store;
const session = useSession();

// The browser's IANA zones, plus whatever the config holds if the browser
// does not list it, so a saved value is never silently swapped for another.
const zones = computed(() => {
  const all = Intl.supportedValuesOf?.('timeZone') ?? [];
  const current = draft.value?.form.timezone;
  return current && !all.includes(current) ? [...all, current] : all;
});

const { isOpen } = usePanel(PANEL.CHAT, {
  onOpen: store.open,
  onClose: ({ swapping }) => { if (!swapping) useChat().focusTick++; },
  canClose: store.canClose
});
</script>

<template>
  <section :id="PANEL.CHAT" class="set-panel" :class="{ open: isOpen }" aria-label="Chat behaviour">
    <SettingsHead title="Chat behaviour" />
    <div v-if="draft" class="settings-content">
      <section class="set-group">
        <header><h3>General</h3></header>
        <div class="set-grid">
          <div><label for="timezone">Timezone</label>
            <select id="timezone" v-model="draft.form.timezone" :disabled="locked('timezone')"><option value="">Server's timezone</option><option v-for="z in zones" :key="z" :value="z">{{ z }}</option></select>
            <small>Used for the date shared with the model.</small></div>
          <div><label for="askUserTimeoutSeconds">Question timeout (seconds)</label>
            <input id="askUserTimeoutSeconds" v-model="draft.form.askUserTimeoutSeconds" type="number" min="0" max="86400" :disabled="locked('askUserTimeoutSeconds')">
            <small>0 waits until you answer.{{ session.personal ? ' Roles can override this timeout.' : '' }}</small></div>
          <div><label for="progressUpdates">Progress updates</label>
            <select id="progressUpdates" v-model="draft.form.progressUpdates" :disabled="locked('progressUpdates')"><option value="false">In the activity details</option><option value="true">In the conversation</option></select>
</div>
          <div v-if="store.admin && draft.imageGeneration.models?.length">
            <label for="imageApproval">Image tool approval</label>
            <select id="imageApproval" :value="draft.imageGeneration.approval ?? 'edits'" :disabled="locked('imageGeneration')"
                    @change="draft.imageGeneration.approval = IMAGE_APPROVALS.find(v => v === ($event.target as HTMLSelectElement).value)">
              <option v-for="v in IMAGE_APPROVALS" :key="v" :value="v">{{ approvals[v] }}</option>
            </select>
            <small>Ask before using image models across the workspace. Edits send source images to the provider. Requests may cost money.</small>
          </div>
          <div v-if="store.admin && draft.imageGeneration.models?.length">
            <label for="imageShowResults">Show results to the chat model</label>
            <select id="imageShowResults" :value="String(draft.imageGeneration.showResults === true)" :disabled="locked('imageGeneration')"
                    @change="draft.imageGeneration.showResults = ($event.target as HTMLSelectElement).value === 'true'">
              <option value="false">No</option><option value="true">Yes, if it takes images</option>
            </select>
            <small>Lets it check each picture it makes. Adds image tokens and sends the picture to the chat model's provider. Edits of Editing only images stay hidden.</small>
          </div>
          <div v-if="store.admin"><label for="autoTitle">New chat titles</label>
            <select id="autoTitle" v-model="draft.form.autoTitle" :disabled="locked('autoTitle')"><option value="true">Written by the chat's model</option><option value="false">The first message</option></select>
            <small>A model-written title costs one short extra request per new chat.</small></div>
        </div>
      </section>
      <details class="set-group settings-disclosure">
        <summary><h3>History and context</h3></summary>
        <div class="set-grid">
          <div><label for="compactThreshold">Compact history above (tokens)</label><input id="compactThreshold" v-model="draft.form.compactThreshold" type="number" min="0" step="1000" :disabled="locked('compactThreshold')"><small>Old tool results are stubbed past this, or sooner if the model's context window needs it. 0 turns it off.</small></div>
          <div><label for="keepTurns">Recent turns to retain</label><input id="keepTurns" v-model="draft.form.keepTurns" type="number" min="1" max="20" :disabled="locked('keepTurns')"><small>Recent turns whose tool results stay in full.</small></div>
          <div><label for="maxHistoryTokens">Hard history limit (tokens)</label><input id="maxHistoryTokens" v-model="draft.form.maxHistoryTokens" type="number" min="0" step="10000" :disabled="locked('maxHistoryTokens')"><small>Past this, the oldest turns stop being sent; they stay visible. Uses the model's estimated context window when available. 0: only the window.</small></div>
          <template v-if="store.admin">
            <div><label for="llmCompaction">Dropped turns</label>
              <select id="llmCompaction" v-model="draft.form.llmCompaction" :disabled="locked('llmCompaction')"><option value="true">Summarise with the chat's model</option><option value="false">Drop without a summary</option></select></div>
            <div><label for="compactionMaxTokens">Summary length cap (tokens)</label><input id="compactionMaxTokens" v-model="draft.form.compactionMaxTokens" type="number" min="256" step="256" :disabled="locked('compactionMaxTokens')"><small>Output tokens for that summary request.</small></div>
          </template>
        </div>
      </details>
      <details class="set-group settings-disclosure">
        <summary><h3>Tool result limits</h3></summary>
        <div class="set-grid">
          <div><label for="maxInlineChars">Shorten older results above (characters)</label><input id="maxInlineChars" v-model="draft.form.maxInlineChars" type="number" min="0" step="1000" :disabled="locked('maxInlineChars')"><small>The turn that fetched it still reads it whole.</small></div>
          <div><label for="maxTurnChars">Shorten immediately above (characters)</label><input id="maxTurnChars" v-model="draft.form.maxTurnChars" type="number" min="0" step="10000" :disabled="locked('maxTurnChars')"><small>A result this big is stubbed right away, even for the turn that fetched it.</small></div>
          <div><label for="compactMinSaved">Minimum savings (characters)</label><input id="compactMinSaved" v-model="draft.form.compactMinSaved" type="number" min="0" step="1000" :disabled="locked('compactMinSaved')"><small>Compacting costs one cache miss, so small savings are skipped.</small></div>
          <div v-if="store.admin"><label for="expandCharBudget">Tool result expansion limit (characters)</label><input id="expandCharBudget" v-model="draft.form.expandCharBudget" type="number" min="0" step="1000" :disabled="locked('expandCharBudget')"><small>What one expand_context call may return.</small></div>
        </div>
      </details>
    </div>
    <SaveBar />
  </section>
</template>
