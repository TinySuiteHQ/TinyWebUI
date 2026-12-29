<script setup lang="ts">
/**
 * Assistants: what holds for all of them. First what is yours (whether the
 * work behind each reply shows, a choice per browser), then, for whoever may
 * change the workspace: assistants on or off, and the defaults every
 * assistant follows where its own definition leaves a setting out (the
 * model, how replies are written and shown), with Tiny's own persona and
 * check-in time. Those are ordinary config keys (assistant* in
 * tinywebui.config.json, PATCH /api/config), edited here through the shared
 * settings draft. Each assistant's own settings are in its dialog.
 */
import { computed } from 'vue';
import { PANEL } from '../../stores/panels.ts';
import { useSession } from '../../stores/session.ts';
import { useAssistant } from '../../stores/assistant.ts';
import { usePanel } from '../usePanel.ts';
import { useSettingsDraft } from '../settings/draft_store.ts';
import SettingsHead from '../settings/SettingsHead.vue';
import SaveBar from '../settings/SaveBar.vue';
import Switch from '../../ui/Switch.vue';
import { FEATURE } from '../../../../shared/features.ts';
import { ASSISTANT_NAME, DEFAULT_ASSISTANT_PROMPT } from '../../../../shared/assistant.ts';

const session = useSession();
const assistant = useAssistant();
const store = useSettingsDraft();
const draft = computed(() => store.draft);
const { locked } = store;
const workspace = computed(() => session.can(FEATURE.SETTINGS));

// The models Tiny may use: the enabled catalog entries, and whatever the
// config names if it is not one of them, so a saved value is never swapped.
const models = computed(() => {
  const d = draft.value;
  if (!d) return [];
  const on = d.models.filter((m) => m.enabled && m.id.trim()).map((m) => ({ id: m.id.trim(), label: m.label.trim() || m.id.trim() }));
  const current = d.form.assistantModel;
  return current && !on.some((m) => m.id === current) ? [...on, { id: current, label: `${current} (not in the catalog)` }] : on;
});

function startFromBuiltIn() {
  if (draft.value) draft.value.form.assistantPrompt = DEFAULT_ASSISTANT_PROMPT;
}

const { isOpen } = usePanel(PANEL.TINY, {
  // Only someone who may change the workspace loads its settings.
  onOpen: () => (workspace.value ? store.open() : undefined),
  canClose: (opts) => (workspace.value ? store.canClose(opts) : true)
});
</script>

<template>
  <section :id="PANEL.TINY" class="set-panel" :class="{ open: isOpen }" aria-label="Assistants">
    <SettingsHead title="Assistants" />
    <div class="settings-content">
      <section class="set-group mine">
        <header><h3>Personal preferences</h3></header>
        <div class="set-grid">
          <div><label for="tiny-show-work">Show work</label>
            <Switch id="tiny-show-work" :on="assistant.showWork" label="Show work"
                    :toggle="async (next) => { assistant.showWork = next; }" />
            <small>Show tool activity and usage below replies. Live browsing previews can still appear.</small></div>
        </div>
      </section>

      <template v-if="workspace && draft">
        <section class="set-group">
          <header><h3>Workspace defaults</h3></header>
          <div class="set-grid">
            <div><label for="assistantEnabled">Assistants</label>
              <select id="assistantEnabled" v-model="draft.form.assistantEnabled" :disabled="locked('assistantEnabled')">
                <option value="true">On</option><option value="false">Off</option>
              </select>
              <small>Turning this off hides assistant threads and pauses daily check-ins.</small></div>
            <div><label for="assistantModel">Default model</label>
              <select id="assistantModel" v-model="draft.form.assistantModel" :disabled="locked('assistantModel')">
                <option value="">The person's own pick</option>
                <option v-for="m in models" :key="m.id" :value="m.id">{{ m.label }}</option>
              </select>
              <small>Assistants can override this in their own settings.</small></div>
            <div><label for="chatSearchAssistants">Ordinary chats can search assistants</label>
              <select id="chatSearchAssistants" v-model="draft.form.chatSearchAssistants" :disabled="locked('chatSearchAssistants')">
                <option value="false">No</option><option value="true">If the assistant allows it</option>
              </select>
              <small>Each person's chats search only their own conversations.</small></div>
          </div>
        </section>

        <details class="set-group settings-disclosure">
        <summary><h3>{{ ASSISTANT_NAME }}?s persona</h3></summary>
          <div class="set-grid">
            <div class="span-2"><label for="assistantPrompt">{{ ASSISTANT_NAME }}'s prompt</label>
              <textarea id="assistantPrompt" v-model="draft.form.assistantPrompt" rows="12" :placeholder="DEFAULT_ASSISTANT_PROMPT"
                        :disabled="locked('assistantPrompt')" />
              <small>Empty uses the built-in persona shown faintly above.
                <button v-if="!draft.form.assistantPrompt.trim()" type="button" class="quiet" :disabled="locked('assistantPrompt')" @click="startFromBuiltIn">Start from the built-in</button></small></div>
          </div>
        </details>

        <details class="set-group settings-disclosure">
        <summary><h3>Reply defaults</h3></summary>
          <div class="set-grid">
            <div><label for="assistantReplyPass">Short replies</label>
              <select id="assistantReplyPass" v-model="draft.form.assistantReplyPass" :disabled="locked('assistantReplyPass')">
                <option value="true">Rewrite a long answer as a text</option><option value="false">Send the answer as written</option>
              </select>
              <small>Uses one extra request. The full report is available under Show work.</small></div>
            <div><label for="assistantNoEmDashes">Em dashes</label>
              <select id="assistantNoEmDashes" v-model="draft.form.assistantNoEmDashes" :disabled="locked('assistantNoEmDashes')">
                <option value="true">Never: replace them</option><option value="false">Leave as written</option>
              </select>
</div>
            <div><label for="assistantScreenshots">Page screenshots</label>
              <select id="assistantScreenshots" v-model="draft.form.assistantScreenshots" :disabled="locked('assistantScreenshots')">
                <option value="true">Show while browsing</option><option value="false">Don't show</option>
              </select>
              <small>Shows TinySearch browser previews when available.</small></div>
          </div>
        </details>

        <details class="set-group settings-disclosure">
        <summary><h3>Daily check-in</h3></summary>
          <div class="set-grid">
            <div><label for="assistantCheckIn">Check in at</label>
              <input id="assistantCheckIn" v-model="draft.form.assistantCheckIn" type="time" :disabled="locked('assistantCheckIn')">
              <small>Applies to new threads, in each person?s time zone. Leave blank to turn it off.</small></div>
          </div>
        </details>
      </template>
    </div>
    <SaveBar v-if="workspace" />
  </section>
</template>
