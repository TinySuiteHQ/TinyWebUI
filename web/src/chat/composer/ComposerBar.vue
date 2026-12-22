<script setup lang="ts">
/**
 * The bar under a message box, one control per job: the paperclip (what goes
 * with the message), Tools (what the model may use, with how many are on),
 * the model chip (which model answers, how hard it thinks), the context ring
 * (how full the chat's context is) and, in the slot, the box's own buttons. Shared by the composer and a question edited in
 * place; `lane` says whose staging list a picked file joins, and `tools`
 * false leaves the switches out of an edit, where they do not belong.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { FEATURE } from '../../../../shared/features.ts';
import { useSession } from '../../stores/session.ts';
import { useConfig } from '../../stores/config.ts';
import { useChat } from '../../stores/chat.ts';
import { useAssistant } from '../../stores/assistant.ts';
import { useAttachments, isLongPaste, DOC_ACCEPT, type Lane } from '../../stores/attachments.ts';
import { usePanels, PANEL } from '../../stores/panels.ts';
import { useContextMeter } from '../../stores/context.ts';
import Icon from '../../ui/Icon.vue';
import Popover from '../../ui/Popover.vue';
import AttachMenu from './AttachMenu.vue';
import ToolsMenu from './ToolsMenu.vue';
import ModelMenu from './ModelMenu.vue';
import ContextUsage from './ContextUsage.vue';
import { tokenCount } from './context_words.ts';
import LibraryDialog from './LibraryDialog.vue';
import CameraDialog from './CameraDialog.vue';
import { levelName } from './levels.ts';

const props = withDefaults(defineProps<{ lane?: Lane, centred?: boolean, tools?: boolean }>(), { lane: 'compose', centred: false, tools: true });
const session = useSession();
const config = useConfig();
const chat = useChat();
const assistant = useAssistant();
const attachments = useAttachments();
const panels = usePanels();
const meter = useContextMeter();

const docInput = ref<HTMLInputElement>();
const imageInput = ref<HTMLInputElement>();
const cameraInput = ref<HTMLInputElement>();
const attachBtn = ref<HTMLButtonElement>();
const toolsBtn = ref<HTMLButtonElement>();
const modelBtn = ref<HTMLButtonElement>();
const contextBtn = ref<HTMLButtonElement>();
const optionsBtn = ref<HTMLButtonElement>();
const compact = computed(() => main.value && chat.messenger);
const modelUnavailable = computed(() => config.cfg?.ready === false);
const toolsUnavailable = computed(() => Boolean(config.cfg?.mcpErrors?.length || config.tools?.servers.some((s) => s.status === 'error')));
const problems = computed(() => modelUnavailable.value || toolsUnavailable.value || Boolean(meter.report?.capacityWarning));
const popover = ref<InstanceType<typeof Popover>>();
type Menu = 'options' | 'attach' | 'tools' | 'model' | 'context';
const menu = ref<Menu | null>(null);
/** The button that opened each menu: where a click outside is judged from, and where focus goes back. */
const opener = (m: Menu | null) => (compact.value && m !== 'attach' ? optionsBtn.value : m === 'attach' ? attachBtn.value : m === 'tools' ? toolsBtn.value : m === 'model' ? modelBtn.value
  : m === 'context' ? contextBtn.value : undefined);
const library = ref(false);
const camera = ref(false);
// The composer's own elements keep their ids (themes rely on #status); a copy in a message has none.
const main = computed(() => props.lane === 'compose');

const showAttach = computed(() => session.can(FEATURE.ATTACHMENTS) || session.can(FEATURE.IMAGES));
const showTools = computed(() => props.tools && session.can(FEATURE.TOOLS));
/** How many tools are on, across the built-ins and every server not switched off. */
const toolsOn = computed(() => {
  const t = config.tools;
  if (!t) return null;
  return t.internal.filter((x) => !x.disabled).length
    + t.servers.filter((s) => s.status !== 'disabled').flatMap((s) => s.tools).filter((x) => !x.disabled).length;
});
// The ring belongs to the composer, not to a question edited in place.
const showContext = computed(() => main.value && meter.report != null);
/** The ring's arc: the share of the window in use, drawn on a circle of radius 7. */
const RING = 2 * Math.PI * 7;
const ringDash = computed(() => `${(meter.share ?? 0) * RING} ${RING}`);
const ringLevel = computed(() => (meter.share == null ? 'unknown' : meter.share >= 0.9 ? 'full' : meter.share >= 0.7 ? 'high' : 'ok'));
const ringTitle = computed(() => {
  const r = meter.report;
  if (!r) return 'Context';
  return r.window ? `Context: ${Math.round((meter.share ?? 0) * 100)}% of ${tokenCount(r.window)} used` : `Context: ${tokenCount(r.used)} tokens`;
});

// The chip opens a menu only when the menu would change something: another
// model to pick, or a thinking level. A menu that opens to say "nothing to
// pick" is a dead end; then the chip just names the model.
const somethingToPick = computed(() => {
  const n = session.me.modelChoices;
  const locked = !session.personal && config.isLocked('model');
  const models = !locked && (n == null || n > 1);
  return models || (session.me.thinking?.choices.length ?? 0) > 1;
});
const picker = computed(() => session.can(FEATURE.MODEL_PICKER) && somethingToPick.value);
// The provider's own default asks for nothing, so the chip claims nothing.
const thinkTag = computed(() => {
  const level = session.thinkingPick;
  return level && level !== 'provider' ? level : null;
});

function stageAll(list: Iterable<File> | null | undefined) {
  for (const f of list || []) {
    const problem = attachments.stage(f, props.lane);
    if (problem) chat.addError(problem);
  }
}
// Both boxes route their paste here: copied files (a screenshot) are staged
// as if picked, and a long text paste becomes a .txt attachment.
function onPaste(e: ClipboardEvent) {
  const data = e.clipboardData;
  if (!data) return;
  if (data.files.length) {
    e.preventDefault();
    stageAll(data.files);
    return;
  }
  const text = data.getData('text/plain');
  if (!isLongPaste(text)) return;
  e.preventDefault();
  stageAll([attachments.pastedFile(text, props.lane)]);
}
function onPicked(e: Event) {
  const el = e.target as HTMLInputElement;
  stageAll(el.files);
  el.value = '';
}
// A phone's own camera app beats anything a page can draw, so a touch device
// gets it through the capture input; elsewhere a webcam dialog takes the shot.
function takePhoto() {
  if (matchMedia('(pointer: coarse)').matches || !navigator.mediaDevices?.getUserMedia) cameraInput.value?.click();
  else camera.value = true;
}

function toggleMenu(which: Menu) { menu.value = menu.value === which ? null : which; }
function closeMenu(refocus = false) {
  const btn = opener(menu.value);
  menu.value = null;
  if (refocus) btn?.focus();
}
function onDocPointer(e: PointerEvent) {
  if (!menu.value) return;
  const t = e.target as Node;
  if (!popover.value?.el?.contains(t) && !opener(menu.value)?.contains(t)) closeMenu();
}
function onDocKey(e: KeyboardEvent) {
  // Escape closes the open menu first; only then does it reach the box (or the page).
  if (e.key === 'Escape' && menu.value) { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointer);
  document.addEventListener('keydown', onDocKey, true);
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointer);
  document.removeEventListener('keydown', onDocKey, true);
});

defineExpose({ stageAll, onPaste });
</script>

<template>
  <input ref="docInput" type="file" multiple hidden :accept="DOC_ACCEPT" @change="onPicked">
  <input ref="imageInput" type="file" multiple hidden accept="image/*" @change="onPicked">
  <input ref="cameraInput" type="file" hidden accept="image/*" capture="environment" @change="onPicked">
  <slot v-if="!compact" name="message" />
  <div class="composer-bar" :class="{ 'conversation-composer-bar': compact }">
    <button v-if="showAttach" :id="main ? 'attach' : undefined" ref="attachBtn" type="button" class="icon-btn composer-attach" title="Attach files"
            aria-label="Attach files" aria-haspopup="menu" :aria-expanded="menu === 'attach'" @click="toggleMenu('attach')">
      <Icon name="paperclip" />
    </button>
    <button v-if="showTools && !compact" :id="main ? 'toolsBtn' : undefined" ref="toolsBtn" type="button" class="composer-tools"
            :title="toolsOn == null ? 'Tools' : `Tools: ${toolsOn} on`" aria-haspopup="menu" :aria-expanded="menu === 'tools'" @click="toggleMenu('tools')">
      <Icon name="sliders" /><span>Tools</span>
      <span v-if="toolsOn" class="composer-tools-count" aria-hidden="true">{{ toolsOn }}</span>
    </button>
    <slot v-if="compact" name="message" />
    <span v-else class="grow" />
    <!-- The chip still says which model answers when it cannot switch; it just stops being a menu. -->
    <!-- Tiny with a model its settings fix: nothing to pick, so no chip. -->
    <button v-if="!compact && !(chat.messenger && assistant.model)" :id="main ? 'modelBtn' : undefined" ref="modelBtn" type="button" class="model-chip composer-model" :class="{ static: !picker }" :disabled="!picker"
            :aria-haspopup="picker ? 'menu' : undefined" :aria-expanded="picker ? menu === 'model' : undefined" :title="picker ? 'Switch model' : 'The model that answers'" @click="toggleMenu('model')">
      <span :id="main ? 'status' : undefined" class="composer-status" :role="main ? 'status' : undefined" :aria-live="main ? 'polite' : undefined">{{ config.status }}</span>
      <span v-if="thinkTag" class="think-tag" :class="{ off: thinkTag === 'off' }" :title="`Thinking: ${levelName(thinkTag)}`">
        {{ levelName(thinkTag) }}
      </span>
      <Icon class="chev" name="chevronDown" />
    </button>
    <button v-if="showContext && !compact" id="contextBtn" ref="contextBtn" type="button" class="icon-btn composer-context" :class="ringLevel"
            :title="ringTitle" :aria-label="ringTitle" aria-haspopup="dialog" :aria-expanded="menu === 'context'" @click="toggleMenu('context')">
      <svg viewBox="0 0 18 18" aria-hidden="true">
        <circle class="ring-track" cx="9" cy="9" r="7" />
        <circle class="ring-fill" cx="9" cy="9" r="7" :stroke-dasharray="ringDash" transform="rotate(-90 9 9)" />
      </svg>
    </button>
    <button v-if="compact" ref="optionsBtn" type="button" class="icon-btn conversation-options"
            aria-label="Conversation options" title="Conversation options" :aria-expanded="!!menu && menu !== 'attach'" @click="menu && menu !== 'attach' ? closeMenu() : toggleMenu('options')">
      <Icon name="sliders" /><span v-if="problems" class="conversation-warning" aria-label="Needs attention">!</span>
    </button>
    <slot />
  </div>
  <Popover v-if="menu" ref="popover" :side="compact && menu !== 'attach' || menu === 'model' || menu === 'context' ? 'right' : 'left'" :centred="centred">
    <AttachMenu v-if="menu === 'attach'" @pick-docs="closeMenu(); docInput?.click()" @pick-images="closeMenu(); imageInput?.click()"
                @take-photo="closeMenu(); takePhoto()" @library="closeMenu(); library = true" />
    <div v-else-if="menu === 'options'" class="conversation-controls">
      <span>{{ assistant.model || session.me.modelLabel || session.me.model || config.model }}</span>
      <span v-if="modelUnavailable" class="meta">No model is connected.</span>
      <span v-if="toolsUnavailable" class="meta">Some tools could not connect.</span>
      <span v-if="meter.report?.capacityWarning" class="meta">{{ meter.report.capacityWarning }}</span>
      <button v-if="picker && !assistant.model" type="button" @click="menu = 'model'">Model and thinking</button>
      <button v-if="showTools" type="button" @click="menu = 'tools'">Tools</button>
      <button v-if="showContext" type="button" @click="menu = 'context'">Context usage</button>
    </div>
    <ToolsMenu v-else-if="menu === 'tools'" @manage="closeMenu(); panels.openPanel(PANEL.MCP)" @close="closeMenu()" />
    <ContextUsage v-else-if="menu === 'context'" />
    <ModelMenu v-else @close="closeMenu()" />
  </Popover>
  <LibraryDialog v-if="library" :lane="lane" @close="library = false" />
  <CameraDialog v-if="camera" @close="camera = false" @photo="stageAll([$event])" />
</template>
