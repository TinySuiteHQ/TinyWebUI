<script setup lang="ts">
/**
 * Sign-in through an OpenID Connect provider (authMode 'oidc'): one button to
 * the provider, and, when a sign-in came back without a session, why.
 */
import { ref } from 'vue';
import { useSession } from '../stores/session.ts';
import { OIDC_START_PATH, SIGNIN_PARAM, isSigninFailure, type SigninFailure } from '../../../shared/signin.ts';

const WHY: Record<SigninFailure, string> = {
  expired: 'That sign-in took too long or began in another browser. Try again.',
  failed: 'The sign-in could not be checked. Try again, or ask an administrator to look at the server log.',
  denied: 'Your account at the provider does not have access here. Ask an administrator.',
  provider: 'The sign-in provider could not be reached. Try again in a moment.',
  disabled: 'This account is disabled. Ask an administrator.'
};

const me = useSession().me;
const reason = new URLSearchParams(location.search).get(SIGNIN_PARAM);
// Said once: a reload of the page should not repeat an old failure.
if (reason !== null) history.replaceState(null, '', location.pathname);
const msg = isSigninFailure(reason) ? WHY[reason] : '';
const busy = ref(false);

function go() {
  busy.value = true;
  location.href = OIDC_START_PATH;
}
</script>

<template>
  <div id="login">
    <div class="login-card">
      <img class="login-logo" src="/favicon.svg" alt="" aria-hidden="true">
      <h2>TinyWebUI</h2>
      <button class="primary" type="button" :disabled="busy" @click="go">Sign in with {{ me.oidcProvider }}</button>
      <div v-if="msg" class="usage login-msg" role="alert">{{ msg }}</div>
    </div>
  </div>
</template>
