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
import { computed, ref, watch } from 'vue';
import type { AssistantModelView, AssistantToolsReply } from '../../../../shared/api.ts';
import { COMMON_MODEL_KEYS, THINKING_CHOICES } from '../../../../shared/settings.ts';
import { pickedLevels } from '../settings/draft.ts';
import { imageCatalog, imageChoices } from '../../../../shared/image_models.ts';
import ImageModelChoice from '../../chat/assistant/ImageModelChoice.vue';
import AssistantModel from '../../chat/assistant/AssistantModel.vue';
import AssistantTools from '../../chat/assistant/AssistantTools.vue';
import { APPROVAL_WORDS, MEMORY_WORDS, REPLIES } from '../../chat/assistant/assistant_options.ts';
import { PANEL } from '../../stores/panels.ts';
import { useSession } from '../../stores/session.ts';
import { useAssistant } from '../../stores/assistant.ts';
import { usePanel } from '../usePanel.ts';
import { useSettingsDraft } from '../settings/draft_store.ts';
import SettingsHead from '../settings/SettingsHead.vue';
import SaveBar from '../settings/SaveBar.vue';
import Switch from '../../ui/Switch.vue';
import { FEATURE } from '../../../../shared/features.ts';
import { APPROVAL_PRESETS, MEMORY_MODES, ASSISTANT_NAME, DEFAULT_ASSISTANT_PROMPT, type AssistantModelSettings } from '../../../../shared/assistant.ts';

const session = useSession();
const assistant = useAssistant();
const store = useSettingsDraft();
const draft = computed(() => store.draft);
const { locked } = store;
const workspace = computed(() => session.can(FEATURE.SETTINGS) && session.me.isAdmin);
const tools = ref<AssistantToolsReply>();
const lastCustom = ref<string[]>([]);
watch(draft, () => { lastCustom.value = []; });
const defaults = computed(() => draft.value?.assistantDefaults);
const allTools = computed<boolean | null>({
  get: () => defaults.value?.tools == null,
  set(all) {
    const d = defaults.value;
    if (!d) return;
    if (all) { lastCustom.value = d.tools ?? []; delete d.tools; }
    else d.tools = [...lastCustom.value];
  }
});
const picked = computed({
  get: () => new Set(defaults.value?.tools ?? []),
  set(value: Set<string>) { if (defaults.value) defaults.value.tools = [...value]; }
});
const settings = computed({
  get: () => defaults.value?.modelSettings ?? {},
  set(value: AssistantModelSettings) {
    if (!defaults.value) return;
    if (Object.keys(value).length) defaults.value.modelSettings = value;
    else delete defaults.value.modelSettings;
  }
});
const checkTime = computed({
  get: () => defaults.value?.checkIn?.time ?? '',
  set(time: string) {
    if (!defaults.value) return;
    if (time) defaults.value.checkIn = { ...defaults.value.checkIn, time };
    else delete defaults.value.checkIn;
  }
});
// Use unsaved model edits too, so switching sections doesn't show stale defaults.
const catalog = computed<AssistantModelView[]>(() => {
  const d = draft.value;
  if (!d) return [];
  return d.models.filter(m => m.enabled && m.id.trim()).map(m => {
    const choices = THINKING_CHOICES.filter(v => pickedLevels(m.thinking).includes(v));
    const level = choices.find(v => v === m.thinking.level) ?? 'provider';
    const values = Object.fromEntries(COMMON_MODEL_KEYS.map(k => [k, m.overrides[k] === '' ? d.form[k] : m.overrides[k]]).filter(([,v]) => v !== ''));
    return { id: m.id.trim(), name: m.label.trim() || m.id.trim(), values, enforced: [],
      thinking: choices.some(v => v !== 'provider') ? { default: level, choices } : null };
  });
});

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
  async onOpen() {
    if (!workspace.value) return;
    await store.open();
    tools.value = await assistant.tools().catch(() => undefined);
  },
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
            <small>On this browser only. Show tool activity and usage below replies. Live previews can still appear.</small></div>
        </div>
      </section>

      <template v-if="workspace && draft && defaults">
        <section class="set-group">
          <header><h3>Workspace</h3><p>These controls apply to everyone.</p></header>
          <div class="set-grid">
            <div><label for="assistantEnabled">Assistants</label>
              <select id="assistantEnabled" v-model="draft.form.assistantEnabled" :disabled="locked('assistantEnabled')">
                <option value="true">On</option><option value="false">Off</option>
              </select>
              <small>Turning this off hides assistant threads and pauses daily check-ins.</small></div>
            <div><label for="chatSearchAssistants">Ordinary chats can search assistants</label>
              <select id="chatSearchAssistants" v-model="draft.form.chatSearchAssistants" :disabled="locked('chatSearchAssistants')">
                <option value="false">No</option><option value="true">If the assistant allows it</option>
              </select>
              <small>Each person's chats search only their own conversations.</small></div>
          </div>
        </section>

        <section class="set-group">
          <header><h3>Assistant defaults</h3><p>Each assistant can override these settings. Role and model restrictions still apply.</p></header>
          <div class="set-grid">
            <div><label for="defaultAssistantModel">Default chat model</label>
              <select id="defaultAssistantModel" v-model="draft.form.assistantModel" :disabled="locked('assistantModel')">
                <option value="">The person's own pick</option>
                <option v-for="m in models" :key="m.id" :value="m.id">{{ m.label }}</option>
              </select>
              <small>Used when the assistant has no model of its own.</small></div>
          </div>
          <fieldset class="assistant-defaults" :disabled="locked('assistantDefaults')">
            <div class="set-grid"><ImageModelChoice workspace id="assistantDefaultImage" v-model="defaults.imageModel"
              :choices="imageChoices(draft.imageGeneration)" :inherited="imageCatalog(draft.imageGeneration).defaultModel" /></div>
            <AssistantModel v-model:model="draft.form.assistantModel" v-model:settings="settings" :catalog="catalog" workspace />
            <AssistantTools v-model:all="allTools" v-model:picked="picked" :tools="tools ?? { servers: [], builtins: [] }" :loaded="!!tools" workspace />
            <details class="assistant-section">
              <summary>Tool approvals <span class="meta">{{ APPROVAL_WORDS[defaults.approval ?? 'workspace'][0] }}</span></summary>
              <div class="set-grid">
                <div><label for="defaultApproval">When connected tools need permission</label>
                  <select id="defaultApproval" :value="defaults.approval ?? 'workspace'" @change="defaults.approval = APPROVAL_PRESETS.find(p => p === ($event.target as HTMLSelectElement).value)">
                    <option v-for="p in APPROVAL_PRESETS" :key="p" :value="p">{{ APPROVAL_WORDS[p][0] }}</option>
                  </select>
                  <small>{{ APPROVAL_WORDS[defaults.approval ?? 'workspace'][1] }} Required approvals still apply.</small>
                </div>
              </div>
            </details>
            <details class="assistant-section">
              <summary>Memory &amp; privacy <span class="meta">{{ MEMORY_WORDS[defaults.memory ?? 'shared'].title }}</span></summary>
              <div class="set-grid">
                <div><label for="defaultMemory">Memory store</label>
                  <select id="defaultMemory" :value="defaults.memory ?? 'shared'" @change="defaults.memory = MEMORY_MODES.find(m => m === ($event.target as HTMLSelectElement).value)">
                    <option v-for="mode in MEMORY_MODES" :key="mode" :value="mode">{{ MEMORY_WORDS[mode].title }}</option>
                  </select>
                  <small>Separate memory requires a compatible server. Conversation visibility stays with each assistant.</small>
                </div>
              </div>
            </details>
          </fieldset>
          <details class="assistant-section">
            <summary>Replies</summary>
            <div class="set-grid">
              <div v-for="r in REPLIES" :key="r.key">
                <label :for="'default-' + r.workspace">{{ r.label }}</label>
                <select :id="'default-' + r.workspace" v-model="draft.form[r.workspace]" :disabled="locked(r.workspace)">
                  <option value="true">{{ r.on }}</option><option value="false">{{ r.off }}</option>
                </select>
                <small>{{ r.hint }}</small>
              </div>
            </div>
          </details>
          <details class="assistant-section">
            <summary>Daily check-in <span class="meta">{{ checkTime || 'Off' }}</span></summary>
            <div class="set-grid">
              <div><label for="defaultCheckTime">Check in at</label>
                <input id="defaultCheckTime" v-model="checkTime" type="time" :disabled="locked('assistantDefaults')">
                <small>For new threads except Tiny, in each person’s time zone. Leave blank for off. Existing schedules stay in Automations.</small>
              </div>
              <div v-if="defaults.checkIn" class="span-2"><label for="defaultCheckPrompt">What to look for</label>
                <textarea id="defaultCheckPrompt" :value="defaults.checkIn.prompt" rows="2" maxlength="4000" :disabled="locked('assistantDefaults')"
                  @input="defaults.checkIn = { ...defaults.checkIn, prompt: ($event.target as HTMLTextAreaElement).value }" />
                <small>Optional instructions for the daily message.</small>
              </div>
            </div>
          </details>
        </section>

        <section class="set-group">
          <header><h3>{{ ASSISTANT_NAME }} only</h3><p>Tiny’s own settings can override these defaults.</p></header>
          <div class="set-grid">
            <div><label for="tinyCheckIn">Daily check-in</label>
              <input id="tinyCheckIn" v-model="draft.form.assistantCheckIn" type="time" :disabled="locked('assistantCheckIn')">
              <small>For new Tiny threads in each person’s time zone. Leave blank for off.</small>
            </div>
            <div class="span-2"><label for="tinyPrompt">Tiny’s persona</label>
              <textarea id="tinyPrompt" v-model="draft.form.assistantPrompt" rows="6" :placeholder="DEFAULT_ASSISTANT_PROMPT" :disabled="locked('assistantPrompt')" />
              <small>Leave blank to use the built-in persona.
                <button v-if="!draft.form.assistantPrompt.trim()" type="button" class="quiet" :disabled="locked('assistantPrompt')" @click="startFromBuiltIn">Start from the built-in</button>
              </small>
            </div>
          </div>
        </section>
      </template>
    </div>
    <SaveBar v-if="workspace" />
  </section>
</template>
