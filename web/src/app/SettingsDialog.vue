<script setup lang="ts">
/**
 * Settings as one dialog: a rail of sections, grouped into what is yours and
 * what runs the place, beside whichever is open. The sections are the panels:
 * each one's code is fetched the first time it is opened, then it stays
 * mounted (see LAZY in lazy.ts); the dialog follows the panels store, it never
 * decides on its own. On a phone there is room for one of the two at a time:
 * the rail is a full-screen list of the sections, and a section picked from
 * it fills the screen with a way back (panels.settingsList).
 */
import { onMounted, ref, watch } from 'vue';
import { usePanels, inSettings, type PanelName } from '../stores/panels.ts';
import { useAdmin } from '../stores/admin.ts';
import { useUi } from '../stores/ui.ts';
import { PANEL } from '../stores/panels.ts';
import Icon from '../ui/Icon.vue';
import { LAZY } from './lazy.ts';

const SECTIONS = [PANEL.ACCOUNT, PANEL.APPEARANCE, PANEL.TINY, PANEL.AUTOMATIONS, PANEL.STATISTICS, PANEL.DATA,
  PANEL.MODELS, PANEL.MODEL_DEFAULTS, PANEL.CHAT, PANEL.ADMIN] as const;

const panels = usePanels();
const admin = useAdmin();
const ui = useUi();
const el = ref<HTMLDialogElement>();

function sync(open: PanelName | null) {
  const dlg = el.value;
  if (!dlg) return;
  if (inSettings(open) && !dlg.open) dlg.showModal();
  else if (!inSettings(open) && dlg.open) dlg.close();
}
watch(() => panels.open, sync);
onMounted(() => sync(panels.open));

// Escape reaches the page's own handler (panels.escape: back a page inside a
// section, else close), so the native cancel must not close it underneath.
function onCancel(e: Event) { e.preventDefault(); }
// The browser can still close it (a repeated Escape with no user activation in
// between): put the store in step, or reopen if a section kept unsaved edits.
function onClose() {
  if (!inSettings(panels.open)) return;
  if (!el.value?.open) el.value?.showModal();
  void panels.closeAll();
}
// A click that lands on the dialog itself is on the backdrop around the frame.
function onClick(e: MouseEvent) { if (e.target === el.value) panels.closeAll(); }
</script>

<template>
  <dialog id="settingsDialog" ref="el" aria-labelledby="settingsDialogTitle" @cancel="onCancel" @close="onClose" @click="onClick">
    <div class="settings-frame" :class="{ listing: ui.narrow && panels.settingsList, picked: ui.narrow && !panels.settingsList }">
      <nav class="settings-rail" aria-label="Settings sections">
        <div class="settings-rail-head">
          <h2 id="settingsDialogTitle">Settings</h2>
        </div>
        <div class="settings-rail-items">
          <template v-for="g in panels.sectionGroups" :key="g.group">
            <div v-if="g.title" class="settings-rail-group" role="presentation">{{ g.title }}</div>
            <button v-for="s in g.items" :id="`toggle-${s.panel}`" :key="s.panel" class="nav-item" type="button"
                    :class="{ active: panels.open === s.panel }" :aria-current="panels.open === s.panel ? 'page' : undefined"
                    @click="panels.openPanel(s.panel)">
              <Icon :name="s.icon" /><span>{{ s.label }}</span>
              <span v-if="s.panel === PANEL.ADMIN && admin.waiting" class="adm-badge"
                    :title="`${admin.waiting} waiting for approval`">{{ admin.waiting }}</span>
              <Icon class="settings-rail-go" name="chevronRight" size="1rem" />
            </button>
          </template>
        </div>
      </nav>
      <div class="settings-body">
        <template v-for="name in SECTIONS" :key="name">
          <component :is="LAZY[name]" v-if="panels.seen.has(name)" />
        </template>
      </div>
      <!-- On a phone, the way from a section back to the list, mirroring the close in the other corner. -->
      <button v-if="ui.narrow && !panels.settingsList" class="icon-btn settings-back" type="button" aria-label="All settings" title="All settings"
              @click="panels.backToList()">
        <Icon name="chevronLeft" />
      </button>
      <!-- Where a dialog's close is looked for: its top-right corner, over the open section's header. -->
      <button class="icon-btn settings-close" type="button" aria-label="Close settings" title="Close" @click="panels.closeAll()">
        <Icon name="x" />
      </button>
    </div>
  </dialog>
</template>
