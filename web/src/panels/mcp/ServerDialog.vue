<script setup lang="ts">
/**
 * Adding an MCP server, or editing one's connection: its entry in mcp.json as
 * fields. Saving sends only what changed, named against the file as it was
 * read, so an edit made elsewhere meanwhile is a warning and not a loss.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { api } from '../../core/api.ts';
import { useConfig } from '../../stores/config.ts';
import { useSession } from '../../stores/session.ts';
import Icon from '../../ui/Icon.vue';
import Modal from '../../ui/Modal.vue';
import MultiPick from '../../ui/MultiPick.vue';
import LongError from './LongError.vue';
import ValueRows from './ValueRows.vue';
import { editOf, formOf, newArg, type ServerForm } from './server_form.ts';
import type { McpServerSaved, McpServersReply, McpServerView, McpTestReply } from '../../../../shared/api.ts';

const props = defineProps<{ name: string | null }>();
const emit = defineEmits<{ close: [], saved: [name: string, notes: string[]] }>();
const config = useConfig();
const session = useSession();

const before = ref<McpServerView | null>(null);
const revision = ref('');
const form = reactive<ServerForm>(formOf(null));
const loading = ref(Boolean(props.name));
const saving = ref(false);
const error = ref('');
/** Someone saved mcp.json since this was opened. */
const conflict = ref(false);
const modal = ref<InstanceType<typeof Modal>>();

const opened = ref(JSON.stringify(form));
const dirty = computed(() => !loading.value && !saving.value && JSON.stringify(form) !== opened.value);
const locked = computed(() => Boolean(config.mcp?.locked));

async function load() {
  error.value = '';
  conflict.value = false;
  loading.value = true;
  try {
    const list = await api.get<McpServersReply>('/api/mcp/servers');
    const found = list.servers.find((s) => s.name === props.name);
    if (!found) throw new Error(list.error ?? `${props.name} is no longer in the config file.`);
    before.value = found;
    revision.value = list.revision;
    Object.assign(form, formOf(found));
    opened.value = JSON.stringify(form);
  } catch (err) { error.value = err.message; }
  loading.value = false;
}
onMounted(() => { if (props.name) void load(); });

/* ---------- trying it out ---------- */

const testing = ref<AbortController | null>(null);
const result = ref<McpTestReply | null>(null);
// A result is about the fields as they were, and so is a test still running.
function dropTest() {
  testing.value?.abort();
  testing.value = null;
  result.value = null;
}
watch(form, dropTest, { deep: true });
onBeforeUnmount(() => testing.value?.abort());

async function test() {
  error.value = '';
  result.value = null;
  let server;
  try { server = editOf(form, before.value); } catch (err) { error.value = err.message; return; }
  const run = testing.value = new AbortController();
  try {
    const out = await api.post<McpTestReply>('/api/mcp/servers/test', { name: form.name.trim(), server, ...(props.name ? { base: props.name } : {}) }, { signal: run.signal });
    if (run.signal.aborted) return;
    found.value = out.tools.map((t) => t.name);
    result.value = out;
  } catch (err) { if (!run.signal.aborted) error.value = err.message; }
  if (testing.value === run) testing.value = null;
}

// Tools there are to hide: what it has now, what a test found, and what is hidden already.
const found = ref<string[]>([]);
const toolNames = computed(() => {
  const prefix = `${props.name}__`;
  const live = config.tools?.servers.find((s) => s.name === props.name)?.tools.map((t) => (t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name)) ?? [];
  return [...new Set([...live, ...found.value, ...(before.value?.hiddenTools ?? [])])].sort().map((value) => ({ value }));
});

/* ---------- saving ---------- */

async function save({ anyway = false } = {}) {
  error.value = '';
  const name = form.name.trim();
  if (!name) { error.value = 'Give it a name.'; return; }
  let server;
  try { server = editOf(form, before.value); } catch (err) { error.value = err.message; return; }
  if (props.name && !Object.keys(server).length) { emit('close'); return; }
  testing.value?.abort();
  saving.value = true;
  try {
    const out = props.name
      ? await api.patch<McpServerSaved>(`/api/mcp/servers/${encodeURIComponent(name)}`, { server, ...(anyway ? {} : { revision: revision.value }) })
      : await api.post<McpServerSaved>('/api/mcp/servers', { name, server });
    emit('saved', name, out.notes);
  } catch (err) {
    if (err.status === 412) conflict.value = true; else error.value = err.message;
    saving.value = false;
  }
}

// The buttons stay in view while the fields scroll, so what a button brings about is scrolled to.
const scroller = ref<HTMLElement>();
watch([result, error, conflict], async () => {
  if (!result.value && !error.value && !conflict.value) return;
  await nextTick();
  scroller.value?.querySelector('.server-test, .organize-error')?.scrollIntoView({ block: 'nearest' });
});

const installHref = (url: string) => (/^https:\/\//.test(url) ? url : '#');
</script>

<template>
  <Modal ref="modal" :dirty="dirty" class="server-dialog" labelledby="serverDialogTitle" icon="mcp" :title="name ? `Edit ${name}` : 'Add MCP server'"
         :subtitle="name ? 'Its connection, for everyone here.' : 'Its tools become available to everyone here.'" @close="emit('close')">
    <form class="modal-body" @submit.prevent="save()">
      <div ref="scroller" class="server-scroll">
      <p v-if="loading" class="field-hint">Loading…</p>
      <fieldset v-else-if="!name || before" class="server-fields" :disabled="saving || locked">
        <div v-if="!name" class="field">
          <label class="field-label" for="serverName">Server name</label>
          <input id="serverName" v-model="form.name" maxlength="32" autocomplete="off" spellcheck="false" placeholder="mealie">
          <p class="field-hint">Letters, digits, “-” and “_”. It starts the names of its tools.</p>
        </div>
        <div v-if="!name" class="field">
          <span id="serverTypeLabel" class="field-label">Connection</span>
          <div class="think-seg server-seg" role="radiogroup" aria-labelledby="serverTypeLabel">
            <button type="button" role="radio" :aria-checked="form.type === 'local'" @click="form.type = 'local'">Local process</button>
            <button type="button" role="radio" :aria-checked="form.type === 'remote'" @click="form.type = 'remote'">Remote server</button>
          </div>
          <p class="field-hint">{{ form.type === 'local' ? 'A program TinyWebUI starts on the machine it runs on.' : 'A server already running at an address.' }}</p>
        </div>

        <template v-if="form.type === 'local'">
          <div class="field">
            <label class="field-label" for="serverCommand">Command</label>
            <input id="serverCommand" v-model="form.command" autocomplete="off" spellcheck="false" placeholder="npx">
          </div>
          <div class="field" role="group" aria-label="Arguments">
            <span class="field-label">Arguments</span>
            <div v-for="(arg, i) in form.args" :key="arg.id" class="value-row one">
              <input v-model="arg.text" :aria-label="`Argument ${i + 1}`" :placeholder="arg.keep !== null ? `${arg.mask} stored, type to replace` : arg.blank ? 'Empty argument' : ''" autocomplete="off" spellcheck="false">
              <button type="button" class="icon-btn" :aria-label="`Remove argument ${i + 1}`" title="Remove" @click="form.args.splice(i, 1)"><Icon name="x" size=".75rem" /></button>
            </div>
            <button type="button" class="link add-row" @click="form.args.push(newArg())">+ Add argument</button>
          </div>
          <ValueRows v-model="form.env" label="Environment variables" noun="variable" name-placeholder="MEALIE_TOKEN" value-placeholder="Value, or ${NAME}" />
        </template>
        <template v-else>
          <div class="field">
            <label class="field-label" for="serverUrl">Server URL</label>
            <input id="serverUrl" v-model="form.url" inputmode="url" autocomplete="off" spellcheck="false" :placeholder="form.urlMask || 'https://example.com/mcp'">
            <p v-if="form.urlMask" class="field-hint">It holds a credential, so only part of it is shown. Type an address to replace it.</p>
          </div>
          <div class="field">
            <label class="field-label" for="serverTransport">Transport</label>
            <select id="serverTransport" v-model="form.transport"><option value="http">Streamable HTTP</option><option value="sse">SSE</option></select>
          </div>
          <ValueRows v-model="form.headers" label="Headers" noun="header" name-placeholder="Authorization" value-placeholder="Bearer ${NAME}" />
        </template>
        <p class="field-hint">Write <code>${NAME}</code> to take a value from TinyWebUI’s environment and keep it out of the file.</p>

        <details class="settings-disclosure">
          <summary>Advanced settings</summary>
          <div class="server-advanced">
            <div v-if="form.type === 'local'" class="field">
              <label class="field-label" for="serverCwd">Working directory</label>
              <input id="serverCwd" v-model="form.cwd" autocomplete="off" spellcheck="false" placeholder="Where TinyWebUI runs">
            </div>
            <div class="field">
              <span class="field-label">Hidden tools</span>
              <MultiPick v-model="form.hiddenTools" :options="toolNames" :complete="false" label="Tools never offered to a model" placeholder="Search tools…" missing="" />
              <p class="field-hint">Never offered to any model. Test the connection to list what it has.</p>
            </div>
            <div v-if="form.type === 'local'" class="field">
              <label class="field-label" for="serverServe">Serve over HTTP (JSON)</label>
              <textarea id="serverServe" v-model="form.serve" rows="3" spellcheck="false" class="mono" placeholder="{ &quot;proxyToken&quot;: { &quot;env&quot;: &quot;…&quot;, &quot;header&quot;: &quot;…&quot; } }" />
              <p class="field-hint">Starts it as one HTTP server for many people, on a port TinyWebUI picks. Blank: over standard input and output.</p>
            </div>
            <div v-if="form.type === 'remote' || form.serve.trim() || form.identityHeader" class="field">
              <label class="field-label" for="serverIdentity">Per-user identity header</label>
              <div class="value-row two">
                <input id="serverIdentity" v-model="form.identityHeader" autocomplete="off" spellcheck="false" placeholder="X-User-Id">
                <select v-model="form.identityClaim" aria-label="What it says" :disabled="!form.identityHeader.trim()">
                  <option value="id">Account id</option><option value="externalId">Sign-in id</option><option value="email">Email</option>
                </select>
              </div>
              <p class="field-hint">Tells the server who each call is for, on a connection of their own. Only for a server that trusts TinyWebUI to say so.</p>
            </div>
            <div class="field">
              <label class="field-label" for="serverIcons">Site icons</label>
              <select id="serverIcons" v-model="form.siteIcons"><option value="default">Default</option><option value="on">Trust the ones it sends</option><option value="off">Ignore them</option></select>
              <p class="field-hint">The icons beside links are seen by everyone, so only a search server you trust should set them.</p>
            </div>
          </div>
        </details>
        <p v-if="before?.otherFields.length" class="field-hint">Also set in the config file, and kept as they are: {{ before.otherFields.join(', ') }}.</p>
      </fieldset>

      <div v-if="result" class="server-test" :class="{ ok: result.ok }" role="status">
        <template v-if="result.ok">
          <b>Connected · {{ result.tools.length }} {{ result.tools.length === 1 ? 'tool' : 'tools' }}</b>
          <details v-if="result.tools.length"><summary>What it offers</summary><ul><li v-for="t in result.tools" :key="t.name" :title="t.description"><code>{{ t.name }}</code></li></ul></details>
        </template>
        <template v-else>
          <b>It did not connect</b>
          <LongError :text="result.error || ''" mono />
          <a v-if="result.install" class="install-link" :href="installHref(result.install.url)" target="_blank" rel="noopener noreferrer">Install {{ result.install.name }}</a>
        </template>
      </div>
      <div v-if="conflict" class="server-test" role="alert">
        <b>The config file changed while this was open</b>
        <p class="field-hint">Saving anyway writes only the fields you changed here, over what is there now.</p>
        <div class="row-actions"><button type="button" @click="load">Load it again</button><button type="button" :disabled="saving" @click="conflict = false; save({ anyway: true })">Save anyway</button></div>
      </div>
      <p v-if="error" class="organize-error" role="alert">{{ error }}</p>
      <p v-if="form.type === 'local' && !loading && !result" class="field-hint">Testing starts this command on the machine {{ session.personal ? 'TinyWebUI runs on, not on yours' : 'TinyWebUI runs on' }}, then stops it. Nothing is saved.</p>
      </div>
      <div class="dialog-actions">
        <button type="button" class="server-test-btn" :disabled="Boolean(testing) || loading || saving || locked" @click="test">{{ testing ? 'Testing…' : 'Test connection' }}</button>
        <button type="button" @click="modal?.requestClose()">Cancel</button>
        <button type="submit" class="primary" :disabled="loading || saving || locked || conflict">{{ saving ? 'Connecting…' : name ? 'Save' : 'Add' }}</button>
      </div>
    </form>
  </Modal>
</template>
