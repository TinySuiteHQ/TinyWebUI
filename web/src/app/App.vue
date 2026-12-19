<script setup lang="ts">
/**
 * Who is asking decides what loads: a sign-in form, a waiting room, or the
 * app. Nothing of the app is mounted (or fetched) before that is known.
 */
import { onMounted, ref } from 'vue';
import { useSession } from '../stores/session.ts';
import { useTheme } from '../stores/theme.ts';
import LoginView from '../auth/LoginView.vue';
import SsoLogin from '../auth/SsoLogin.vue';
import { ownSessions } from '../../../shared/settings.ts';
import WaitingRoom from '../auth/WaitingRoom.vue';
import AppShell from './AppShell.vue';

const session = useSession();
const phase = ref<'booting' | 'login' | 'sso' | 'gate' | 'ready'>('booting');

onMounted(async () => {
  // Last visit's theme straight away, sign-in page included; AppShell corrects it.
  useTheme().init();
  const me = await session.loadAccess();
  if (me.user && me.user.status !== 'approved') phase.value = 'gate';
  else if (ownSessions(me.authMode) && !me.user) phase.value = me.authMode === 'oidc' ? 'sso' : 'login';
  else phase.value = 'ready';
});
</script>

<template>
  <div v-if="phase === 'booting'" class="boot" aria-busy="true" />
  <LoginView v-else-if="phase === 'login'" />
  <SsoLogin v-else-if="phase === 'sso'" />
  <WaitingRoom v-else-if="phase === 'gate'" />
  <AppShell v-else />
</template>
