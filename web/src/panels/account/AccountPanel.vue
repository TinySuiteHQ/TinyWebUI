<script setup lang="ts">
/**
 * Account: what is only this person's. Their display name and password (local
 * accounts only), and their own instructions (when an admin lets people set
 * them). Each saves on its own; none is part of the shared settings draft.
 */
import { useConfirmation } from '../../stores/confirmation.ts';
import { computed, ref } from 'vue';
import { api } from '../../core/api.ts';
import { useSession } from '../../stores/session.ts';
import { useChat } from '../../stores/chat.ts';
import { PANEL } from '../../stores/panels.ts';
import { usePanel } from '../usePanel.ts';

const session = useSession();

const canInstruct = computed(() => Boolean(session.me.customize?.includes('instructions')));
const ownPassword = computed(() => Boolean(session.me.hasPassword));

/* ---------- display name ---------- */

const displayName = ref('');
const savedName = ref('');
const nameMsg = ref('');
const nameBusy = ref(false);
const nameDirty = computed(() => displayName.value.trim() !== savedName.value);
const nameLocked = computed(() => Boolean(session.me.nameFromConfig));
// Against the name on the account, not the one filled in from the email: that one can be kept too.
const canSaveName = computed(() => Boolean(displayName.value.trim()) && displayName.value.trim() !== (session.me.user?.name || ''));

function loadName() {
  savedName.value = session.displayName;
  displayName.value = savedName.value;
  nameMsg.value = '';
}

async function saveName() {
  nameBusy.value = true;
  nameMsg.value = '';
  try {
    await api.post<void>('/api/me/name', { name: displayName.value.trim() });
    await session.loadAccess();
    loadName();
    nameMsg.value = 'saved';
  } catch (err) { nameMsg.value = err.message; } finally { nameBusy.value = false; }
}

/* ---------- instructions ---------- */

const instructions = ref('');
const savedInstructions = ref('');
const msg = ref('');
const busy = ref(false);
const dirty = computed(() => instructions.value.trim() !== savedInstructions.value.trim());

function loadInstructions() {
  savedInstructions.value = session.me.instructions || '';
  instructions.value = savedInstructions.value;
}

async function saveInstructions() {
  busy.value = true;
  msg.value = '';
  try {
    await api.post<void>('/api/me/prefs', { instructions: instructions.value.trim() || null });
    await session.loadAccess();
    loadInstructions();
    msg.value = 'saved';
  } catch (err) { msg.value = `save failed (${err.message})`; } finally { busy.value = false; }
}

async function canClose() {
  const unsaved: string[] = [];
  if (nameDirty.value) unsaved.push('display name');
  if (dirty.value) unsaved.push('instructions');
  if (!unsaved.length) return true;
  if (!await useConfirmation().ask({ title: `Discard your unsaved ${unsaved.join(' and ')}?`, label: 'Discard changes' })) return false;
  loadName();
  if (dirty.value) loadInstructions();
  return true;
}

/* ---------- password ---------- */

const pw = ref({ current: '', next: '', confirm: '' });
const pwMsg = ref('');
const pwOk = ref(false);
const pwBusy = ref(false);
async function changePassword() {
  pwMsg.value = '';
  pwOk.value = false;
  if (pw.value.next !== pw.value.confirm) { pwMsg.value = 'The two new passwords do not match.'; return; }
  pwBusy.value = true;
  try {
    await api.post<void>('/api/me/password', { current: pw.value.current, password: pw.value.next });
    pw.value = { current: '', next: '', confirm: '' };
    pwMsg.value = 'Password changed. Your other sessions were signed out.';
    pwOk.value = true;
  } catch (err) { pwMsg.value = err.message; } finally { pwBusy.value = false; }
}

const { isOpen } = usePanel(PANEL.ACCOUNT, {
  onOpen: () => { msg.value = ''; pwMsg.value = ''; loadName(); loadInstructions(); },
  onClose: ({ swapping }) => { if (!swapping) useChat().focusTick++; },
  canClose
});
</script>

<template>
  <section :id="PANEL.ACCOUNT" class="set-panel" :class="{ open: isOpen }" aria-label="Account">
    <div class="panel-head"><h2>Account</h2></div>
    <div class="settings-content">
      <!-- Local accounts only; a gateway or OIDC account gets its name from there. -->
      <form v-if="ownPassword" class="set-group mine" @submit.prevent="saveName">
        <header><h3>Display name</h3><p>Only what you are shown as. You still sign in with your email.</p></header>
        <div class="set-grid">
          <div><label for="displayName">Display name</label>
            <input id="displayName" v-model="displayName" type="text" autocomplete="nickname" maxlength="60" required :disabled="nameLocked">
            <small v-if="nameLocked">Set in the config file.</small></div>
        </div>
        <div v-if="!nameLocked" class="pw-actions"><button class="primary" type="submit" :disabled="nameBusy || !canSaveName">Save display name</button>
          <span class="pw-msg" :class="{ ok: nameMsg === 'saved' }" role="status">{{ nameMsg }}</span></div>
      </form>
      <form v-if="canInstruct" class="set-group mine" @submit.prevent="saveInstructions">
        <header><h3>Personal instructions</h3><p>Applied to your chats after the system prompt.</p></header>
        <textarea v-model="instructions" rows="5" maxlength="4000" aria-label="My instructions" />
        <div class="pw-actions"><button class="primary" type="submit" :disabled="busy || !dirty">Save instructions</button>
          <span class="pw-msg" :class="{ ok: msg === 'saved' }" role="status">{{ msg }}</span></div>
      </form>
      <!-- Local accounts only; behind a gateway (SSO) there is no password here to change. -->
      <form v-if="ownPassword" class="set-group mine" @submit.prevent="changePassword">
        <header><h3>Change password</h3><p>At least {{ session.me.passwordMin }} characters. Changing it signs out your other sessions.</p></header>
        <!-- Tells password managers whose password this is; without it they guess, and fill the chat search. -->
        <input type="text" autocomplete="username" :value="session.me.user?.email || ''" hidden>
        <div class="set-grid">
          <div><label for="pwCurrent">Current password</label><input id="pwCurrent" v-model="pw.current" type="password" autocomplete="current-password" required></div>
          <div><label for="pwNew">New password</label><input id="pwNew" v-model="pw.next" type="password" autocomplete="new-password" :minlength="session.me.passwordMin || 0" required></div>
          <div><label for="pwConfirm">Confirm new password</label><input id="pwConfirm" v-model="pw.confirm" type="password" autocomplete="new-password" required></div>
        </div>
        <div class="pw-actions"><button class="primary" type="submit" :disabled="pwBusy">Change password</button>
          <span class="pw-msg" :class="{ ok: pwOk }" role="status">{{ pwMsg }}</span></div>
      </form>
    </div>
  </section>
</template>
