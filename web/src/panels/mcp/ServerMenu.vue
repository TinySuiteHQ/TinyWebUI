<script setup lang="ts">
/** One server's "…" menu on the MCP page. Everything in it is for everyone here, never for one chat. */
import Icon from '../../ui/Icon.vue';
import ConfirmButton from '../../ui/ConfirmButton.vue';
import Popover from '../../ui/Popover.vue';
import { useMenu } from '../../ui/use_menu.ts';

const props = defineProps<{ name: string, status: string, /** Set in code or frozen: nothing about it can be changed. */ locked: boolean }>();
const emit = defineEmits<{ edit: [], tools: [], test: [], reconnect: [], toggle: [disabled: boolean], remove: [] }>();
const { open, root, pop } = useMenu();
const off = () => props.status === 'disabled';
function pick(run: () => void) { open.value = false; run(); }
</script>

<template>
  <div ref="root" class="server-menu">
    <button type="button" class="icon-btn" aria-haspopup="menu" :aria-expanded="open" :aria-label="`${name}: more`" title="More" @click="open = !open"><Icon name="more" /></button>
    <Popover v-if="open" ref="pop" side="right" class="server-menu-pop" :aria-label="name">
      <button v-if="!locked" type="button" class="pop-item" role="menuitem" @click="pick(() => emit('edit'))"><Icon name="edit" />Edit connection</button>
      <button v-if="!off()" type="button" class="pop-item" role="menuitem" @click="pick(() => emit('tools'))"><Icon name="sliders" />View tools and approvals</button>
      <button v-if="!off()" type="button" class="pop-item" role="menuitem" @click="pick(() => emit('reconnect'))"><Icon name="retry" />Reconnect</button>
      <button v-else-if="!locked" type="button" class="pop-item" role="menuitem" @click="pick(() => emit('test'))"><Icon name="retry" />Test connection</button>
      <template v-if="!locked">
        <button type="button" class="pop-item" role="menuitem" @click="pick(() => emit('toggle', !off()))"><Icon :name="off() ? 'check' : 'stop'" />{{ off() ? 'Enable' : 'Disable' }} for everyone</button>
        <hr class="pop-sep">
        <ConfirmButton menu label="Remove server" verb="remove" @confirm="pick(() => emit('remove'))"
                       hint="Its entry in the config file is deleted, with any credentials in it, and its tools are gone for everyone. To keep the entry, disable it instead." />
      </template>
    </Popover>
  </div>
</template>
