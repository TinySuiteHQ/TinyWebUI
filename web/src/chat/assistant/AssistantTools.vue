<script setup lang="ts">
import { computed, ref } from 'vue';
import type { AssistantToolsReply } from '../../../../shared/api.ts';

const props = defineProps<{ tools: AssistantToolsReply, loaded: boolean, workspace?: boolean, inherited?: string[] | null }>();
const all = defineModel<boolean | null>('all', { required: true });
const picked = defineModel<Set<string>>('picked', { required: true });
const query = ref('');
const search = computed(() => query.value.trim().toLowerCase());

const labels = new Map(Object.entries({
  search_chats: 'Search conversations',
  create_file: 'Create files',
  generate_image: 'Generate images',
  edit_image: 'Edit images',
  react: 'React with emoji',
  manage_assistant: 'Manage assistants',
  manage_automation: 'Manage automations',
  manage_mcp: 'Manage MCP servers'
}));
const known = computed(() => new Set([
  ...props.tools.builtins.map(t => t.name),
  ...props.tools.servers.flatMap(s => [s.name, ...s.tools.map(t => t.name)])
]));
const missing = computed(() => [...picked.value].filter(name => !known.value.has(name)));
const groups = computed(() => {
  const sources = [{ name: '', tools: props.tools.builtins }, ...props.tools.servers];
  return sources.map(({ name, tools }) => {
    const title = name || 'Built-in tools';
    const whole = !!name && picked.value.has(name);
    const rows = tools.map(t => {
      const label = name ? t.name.replace(name + '__', '') : labels.get(t.name) ?? t.name;
      return { ...t, label, checked: whole || picked.value.has(t.name) };
    });
    const matches = title.toLowerCase().includes(search.value);
    const visible = matches ? rows : rows.filter(t => [t.label, t.name, t.description].some(v => v?.toLowerCase().includes(search.value)));
    return { name, title, whole, rows, visible, count: rows.filter(t => t.checked).length };
  }).filter(g => g.visible.length || (g.name && !search.value));
});
const inheritedText = computed(() => !props.inherited ? 'All tools' : !props.inherited.length ? 'Basics only' : props.inherited.length + ' selected');
const summary = computed(() => {
  if (all.value === null) return `Inherit (${inheritedText.value})`;
  if (all.value) return 'All tools';
  if (!picked.value.size) return 'Basics only';
  if (!props.loaded) return 'Custom';
  const servers = props.tools.servers.filter(s => picked.value.has(s.name));
  const count = picked.value.size - servers.length - missing.value.length;
  return [servers.length && `${servers.length} whole server${servers.length === 1 ? '' : 's'}`,
    count && `${count} tool${count === 1 ? '' : 's'}`, missing.value.length && `${missing.value.length} unavailable`].filter(Boolean).join(' · ');
});

type Group = typeof groups.value[number];
function toggleServer(group: Group) {
  const next = new Set(picked.value);
  for (const t of group.rows) next.delete(t.name);
  if (group.whole) next.delete(group.name);
  else next.add(group.name);
  picked.value = next;
}
function toggle(name: string, group?: Group) {
  const next = new Set(picked.value);
  // Only an explicit whole-server choice grants future tools.
  if (group?.whole) {
    next.delete(group.name);
    for (const t of group.rows) next.add(t.name);
  }
  if (next.has(name)) next.delete(name);
  else next.add(name);
  picked.value = next;
}
</script>

<template>
  <details class="assistant-section">
    <summary><span>Tools</span><span class="meta">{{ summary }}</span></summary>
    <div class="assistant-tools-mode tool-scope" role="radiogroup" aria-label="Tool access">
      <label v-if="!workspace" class="choice inherit-tools"><input v-model="all" type="radio" name="toolScope" :value="null"><b>Inherit ({{ inheritedText }})</b></label>
      <label class="choice"><input v-model="all" type="radio" name="toolScope" :value="true"><b>All tools</b></label>
      <label class="choice"><input v-model="all" type="radio" name="toolScope" :value="false"><b>Custom</b></label>
    </div>
    <p v-if="all === null" class="field-hint">{{ inherited?.length ? inherited.map(t => labels.get(t) ?? t).join(', ') : 'Follows the workspace default for assistants.' }}</p>
    <p v-else-if="all" class="field-hint">Includes tools you gain access to later.</p>
    <template v-else>
      <p class="field-hint">The assistant can always ask questions, track tasks, read attachments and retrieve earlier context.</p>
      <p v-if="!loaded" class="int-error">Couldn’t load tools. Your saved choices are preserved. Reopen this editor to try again.</p>
      <div v-else class="assistant-tools">
        <input v-model="query" type="search" aria-label="Search tools and servers" placeholder="Search tools and servers" @keydown.enter.prevent>
        <div v-if="missing.length" class="tool-unavailable">
          <p class="field-hint">Unavailable selections are kept unless you remove them.</p>
          <div v-for="name in missing" :key="name" class="assistant-tool">
            <span>{{ name }}</span><button type="button" class="link" :aria-label="`Remove ${name}`" @click="toggle(name)">Remove</button>
          </div>
        </div>
        <p v-if="!groups.length" class="field-hint">{{ search ? 'No matching tools or servers.' : 'No additional tools available.' }}</p>
        <details v-for="g in groups" :key="(search ? 'search:' : 'group:') + g.name" class="assistant-server" :open="!g.name || !!search">
          <summary>{{ g.title }} <span class="meta">{{ g.whole ? 'All + future' : g.count + ' of ' + g.rows.length }}</span></summary>
          <label v-if="g.name && !search" class="assistant-tool tool-whole">
            <input type="checkbox" :checked="g.whole" @change="toggleServer(g)">
            <span>All current and future tools</span>
          </label>
          <label v-for="t in g.visible" :key="t.name" class="assistant-tool" :title="t.name">
            <input type="checkbox" :checked="t.checked" @change="toggle(t.name, g)">
            <span>{{ t.label }}<small v-if="t.description && (g.name || !labels.has(t.name))">{{ t.description }}</small></span>
          </label>
        </details>
      </div>
    </template>
  </details>
</template>
