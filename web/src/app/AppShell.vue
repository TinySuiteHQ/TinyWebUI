<script setup lang="ts">
/**
 * The signed-in app: the sidebar, the chat, the Files and MCP pages over it, the
 * settings dialog, and the file viewer over everything. The only wiring: stores do nothing until this starts them.
 */
import { nextTick, onBeforeUnmount, onMounted, watch, watchEffect } from 'vue';
import { FEATURE } from '../../../shared/features.ts';
import { useSession } from '../stores/session.ts';
import { useConfig } from '../stores/config.ts';
import { useChats } from '../stores/chats.ts';
import { useChat } from '../stores/chat.ts';
import { useContextMeter } from '../stores/context.ts';
import { useChatTools } from '../stores/tools.ts';
import ConfirmationDialog from '../ui/ConfirmationDialog.vue';
import { useConfirmation } from '../stores/confirmation.ts';
import { usePanels, PANEL, inSettings } from '../stores/panels.ts';
import { useUi } from '../stores/ui.ts';
import { useTheme } from '../stores/theme.ts';
import Icon from '../ui/Icon.vue';
import Sidebar from '../chat/sidebar/Sidebar.vue';
import ChatView from '../chat/ChatView.vue';
import ThreadMedia from '../chat/assistant/ThreadMedia.vue';
import SettingsDialog from './SettingsDialog.vue';
import { FileViewer, LAZY, warmUp } from './lazy.ts';
import { useViewer } from '../stores/viewer.ts';

const session = useSession();
const config = useConfig();
const chat = useChat();
const panels = usePanels();
const confirmation = useConfirmation();
onBeforeUnmount(() => confirmation.finish(false));
const ui = useUi();
const viewer = useViewer();

// What themes may read (web/public/themes/README.md): the app's state as
// attributes on <html>, never its internals.
watchEffect(() => {
  const root = document.documentElement.dataset;
  root.busy = chat.busy ? 'true' : 'false';
  root.empty = chat.empty ? 'true' : 'false';
});

// Each chat runs on its own model, so the composer's model chip, thinking
// levels and image check follow the chat that is open.
watch(() => chat.chatId, (id) => { session.setChat(id || null); });

function onMenu() {
  ui.toggleMenu();
  // This button hides as the sidebar opens; focus goes on to the toggle that took its place.
  if (!ui.narrow) nextTick(() => document.getElementById('side-collapse')?.focus());
}

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if (ui.narrow && ui.drawerOpen) { ui.closeDrawer(); return; }
  panels.escape();
}

onMounted(() => {
  ui.init();
  chat.init();
  useContextMeter().init();
  chat.start();
  useChats().load();
  // The theme the server says, over the one App painted from last visit.
  useTheme().load();
  // Tools render read-only for non-admins, so they wait on the config.
  config.load().then(() => {
    if (config.setupNeeded) panels.openPanel(PANEL.MODELS);
    if (session.can(FEATURE.TOOLS)) config.loadTools();
    useChatTools().init();
  });
  if (session.can(FEATURE.MCP)) config.loadMcp();
  document.addEventListener('keydown', onKey);
  // The pages behind the chat are fetched once the browser is idle, so their first open is instant.
  warmUp([...panels.sections.map((s) => s.panel), PANEL.FILES, PANEL.MCP]);
});
onBeforeUnmount(() => document.removeEventListener('keydown', onKey));
</script>

<template>
  <div id="shell" :class="{ 'side-collapsed': ui.collapsed && !ui.narrow }">
    <div id="side-backdrop" :class="{ open: ui.narrow && ui.drawerOpen }" @click="ui.closeDrawer()" />
    <Sidebar />
    <!-- A new assistant thread is not the blank page: it keeps its head on top
         and shows the assistant's greeting, as every thread does. -->
    <main :class="{ 'empty-chat': chat.empty && !chat.messenger }" :inert="ui.narrow && ui.drawerOpen">
      <!-- The way back to the sidebar, and so out of every panel: on a phone it
           opens the drawer; on a desktop it shows only while the sidebar is
           collapsed, since the open sidebar carries its own toggle. -->
      <button v-show="ui.narrow || ui.collapsed" id="menu" class="icon-btn" type="button" aria-label="Show sidebar" title="Show sidebar" aria-controls="side"
              :aria-expanded="ui.narrow ? ui.drawerOpen : !ui.collapsed" @click="onMenu">
        <Icon name="sidebar" />
      </button>
      <component :is="LAZY[PANEL.FILES]" v-if="panels.seen.has(PANEL.FILES)" />
      <component :is="LAZY[PANEL.MCP]" v-if="panels.seen.has(PANEL.MCP)" />
      <ChatView />
    </main>
    <!-- Beside the thread, not over it, so the conversation stays readable. A page in main (Files, MCP) covers the thread, and this with it. -->
    <ThreadMedia v-if="chat.messenger && ui.threadInfo && (panels.open === null || inSettings(panels.open))" />
    <SettingsDialog />
    <ConfirmationDialog v-if="confirmation.request" v-bind="confirmation.request" danger
                        @close="confirmation.finish(false)" @confirm="confirmation.finish(true)" />
    <FileViewer v-if="viewer.current" />
  </div>
</template>
