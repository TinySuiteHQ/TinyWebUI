<script setup lang="ts">
/**
 * The composer's Tools menu: which of the tools this chat could use it does
 * use. What is listed is what its model, the person's role and its assistant
 * allow; a switch here takes something out of this one conversation and
 * changes nothing for any other. The servers themselves are the MCP page's.
 */
import { onMounted } from 'vue';
import { FEATURE } from '../../../../shared/features.ts';
import { useSession } from '../../stores/session.ts';
import { useChatTools } from '../../stores/tools.ts';
import Icon from '../../ui/Icon.vue';
import Switch from '../../ui/Switch.vue';

const emit = defineEmits<{ manage: [] }>();
const session = useSession();
const tools = useChatTools();

/** "tinysearch__search_images" as "Search images": the server is the heading above it. */
function words(name: string, server: string | null) {
  const own = server && name.startsWith(`${server}__`) ? name.slice(server.length + 2) : name;
  const text = own.replace(/[_-]+/g, ' ').trim();
  return text ? text[0]!.toUpperCase() + text.slice(1) : name;
}
const hint = (t: { name: string, description: string }) => [t.name, t.description].filter(Boolean).join('\n\n');
// The store shows the change at once and says so if it could not be kept.
const flip = async (run: () => void) => run();

// Read again whenever it opens: a server may have come up or gone since.
onMounted(() => tools.load());
</script>

<template>
  <div v-if="tools.report" class="pop-label pop-count"><span>Tools in this chat</span><span class="pop-meta">{{ tools.on }} of {{ tools.total }}</span></div>
  <div v-if="tools.error" class="pop-note pop-warn" role="alert">{{ tools.error }}</div>
  <div v-if="tools.report?.modelTools === false" class="pop-note pop-warn">The current model is set to use no tools.</div>
  <div class="pop-scroll">
    <div v-if="!tools.report && !tools.error" class="pop-note">Loading tools…</div>
    <template v-else-if="tools.report">
      <details v-if="tools.report.builtins.length" class="pop-group">
        <summary class="pop-item">
          <span class="pop-name">Built-in tools</span>
          <span class="pop-meta">{{ tools.countOn(tools.report.builtins, null) }}/{{ tools.report.builtins.length }}</span>
        </summary>
        <div class="pop-tools">
          <div v-for="t in tools.report.builtins" :key="t.name" class="pop-tool">
            <span class="pop-tool-name" :title="hint(t)">{{ words(t.name, null) }}</span>
            <Switch :on="tools.isToolOn(t.name)" :label="t.name" :toggle="(next) => flip(() => tools.setTool(t.name, next))" />
          </div>
        </div>
      </details>
      <details v-for="s in tools.report.servers" :key="s.name" class="pop-group">
        <summary class="pop-item">
          <span class="pop-name">{{ s.name }}</span>
          <span class="pop-meta">{{ s.connected ? `${tools.countOn(s.tools, s.name)}/${s.tools.length}` : 'not connected' }}</span>
          <Switch :on="tools.isServerOn(s.name)" :label="`${s.name} in this chat`" :toggle="(next) => flip(() => tools.setServer(s.name, next))" />
        </summary>
        <!-- With the server off its tools keep their own switches, for when it is back on. -->
        <div class="pop-tools" :class="{ dim: !tools.isServerOn(s.name) }">
          <div v-for="t in s.tools" :key="t.name" class="pop-tool">
            <span class="pop-tool-name" :title="hint(t)">{{ words(t.name, s.name) }}</span>
            <Switch :on="tools.isToolOn(t.name)" :label="t.name" :toggle="(next) => flip(() => tools.setTool(t.name, next))" />
          </div>
          <div v-if="!s.tools.length" class="pop-note">{{ s.connected ? 'No tools' : 'Its tools appear here once it is connected.' }}</div>
        </div>
      </details>
    </template>
  </div>
  <div v-if="tools.report?.offForEveryone && session.can(FEATURE.MCP)" class="pop-note">{{ tools.report.offForEveryone }} more {{ tools.report.offForEveryone === 1 ? 'is' : 'are' }} switched off for everyone on the MCP page.</div>
  <div class="pop-feet">
    <button type="button" class="pop-item pop-foot" :disabled="!tools.changed" @click="tools.reset()">Reset to defaults</button>
    <button v-if="session.can(FEATURE.MCP)" type="button" class="pop-item pop-foot" @click="emit('manage')">
      Manage MCP servers<Icon name="chevronRight" size=".875rem" class="pop-foot-go" />
    </button>
  </div>
</template>
