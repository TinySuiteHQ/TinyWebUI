<script setup lang="ts">
/**
 * One assistant turn, as the person reads it: its work folded into rows, with
 * what the model said along the way readable between them and the newest row
 * the live status; anything that needs the person inline; then the answer,
 * with the cost in a meta line under it. In a messenger thread what was said
 * along the way is a message of its own, and the work behind it shows only when
 * asked for; the draft its message pass rewrote stays in the work. A settled answer can be copied, edited in place, forked from or deleted; each
 * change says what it will do first (HistoryDialog).
 */
import { computed, nextTick, ref } from 'vue';
import { segments, type Turn, type ToolStep } from '../../model/turn_model.ts';
import ActivityDrawer from './ActivityDrawer.vue';
import ApprovalPrompt from './ApprovalPrompt.vue';
import QuestionCard from './QuestionCard.vue';
import Markdown from '../Markdown.vue';
import UsageLine from './UsageLine.vue';
import OutputCards from './OutputCards.vue';
import BrowserCard from './BrowserCard.vue';
import LiveShot from './LiveShot.vue';
import TurnCitations from './TurnCitations.vue';
import TurnError from './TurnError.vue';
import ReactionPicker from '../assistant/ReactionPicker.vue';
import { useAssistant } from '../../stores/assistant.ts';
import { quoteOf } from '../../../../shared/assistant.ts';
import { clock, full } from '../../core/when.ts';
import type { UserItem } from '../../model/turn_model.ts';
import Icon from '../../ui/Icon.vue';
import { useChat } from '../../stores/chat.ts';
import { useConfig } from '../../stores/config.ts';

const props = defineProps<{ turn: Turn, questionSeq: number | null }>();
const chat = useChat();
const assistant = useAssistant();
const config = useConfig();

// The assistant chat: a messenger. The work behind a reply is folded away
// unless asked for, and a reply can be reacted to and answered.
const messenger = computed(() => chat.messenger);
const showWork = computed(() => !messenger.value || assistant.showWork);
const question = computed(() => chat.model.items.find((i): i is UserItem => i.kind === 'user' && i.seq === props.questionSeq) ?? null);
const myReaction = computed(() => question.value?.reactions.user);
function reply() {
  if (props.questionSeq != null) chat.replyTo = { seq: props.questionSeq, to: 'assistant', quote: quoteOf(props.turn.answer) };
}
function react(emoji: string) { if (props.questionSeq != null) chat.react(props.questionSeq, emoji); }

// A messenger shows a message once it is one. Prose after tools may be a
// draft the message pass is about to replace, so until that pass starts
// (or the turn ends with the draft as its message) it stays "typing…":
// showing it would flash one answer, then another.
const answerShown = computed(() => !messenger.value || props.turn.done || props.turn.replied);
const typing = computed(() => messenger.value && !props.turn.done && !(answerShown.value && props.turn.answer) && !props.turn.pending.length);

const segs = computed(() => segments(props.turn, { updates: config.cfg?.progressUpdates === true }));
// One mascot per turn, beside the first thing it says: prose that streamed as
// the answer keeps it when a tool call turns it into a note, so nothing jumps.
const firstNote = computed(() => segs.value.find((s) => s.kind === 'note')?.id ?? null);
/** A run is drawn when the work shows and it holds something to open, or it is the live one (the status line). */
const drawn = (i: number) => {
  const s = segs.value[i];
  return showWork.value && s.kind === 'work' && (s.entries.some((e) => e.kind !== 'usage') || (!props.turn.done && i === segs.value.length - 1));
};
const newest = (i: number) => !props.turn.done && i === segs.value.length - 1;
const stepOf = (id: string) => props.turn.activity.find((e): e is ToolStep => e.kind === 'tool' && e.id === id);
const rounds = computed(() => props.turn.usage.length);

const copied = ref(false);
async function copy() {
  try {
    await navigator.clipboard.writeText(props.turn.answer);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1500);
  } catch { /* clipboard blocked: nothing to say */ }
}

/* ---------- changing it: only once it is settled and stored ---------- */

const stored = computed(() => props.turn.done && props.questionSeq != null);
const editing = ref(false);
const text = ref('');
const area = ref<HTMLTextAreaElement>();

/** Grow with the text (wrapped lines included, which counting \n misses); CSS caps it at 60dvh, then it scrolls. */
function fit() {
  const el = area.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + 2}px`;
}
function beginEdit() {
  if (chat.busy) return;
  text.value = props.turn.answer;
  editing.value = true;
  nextTick(() => { fit(); area.value?.focus(); });
}
async function save() {
  const content = text.value;
  const seq = props.questionSeq;
  if (!content.trim() || seq == null) return;
  if (content === props.turn.answer) { editing.value = false; return; }
  if (await chat.askAction({ kind: 'edit-answer', itemId: props.turn.id, seq, content })) editing.value = false;
}
function fork() { if (props.questionSeq != null) chat.askAction({ kind: 'fork', itemId: props.turn.id, seq: props.questionSeq, at: 'answer' }); }
function remove() { if (props.questionSeq != null) chat.askAction({ kind: 'delete-answer', itemId: props.turn.id, seq: props.questionSeq }); }
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); editing.value = false; }
  // Answers are long and markdown: Enter is a new line here; Ctrl/Cmd+Enter saves.
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
}
</script>

<template>
  <div class="turn" :data-item="turn.id" :class="{ live: !turn.done, messenger }">
    <template v-for="(s, i) in segs" :key="s.id">
      <ActivityDrawer v-if="s.kind === 'work' && drawn(i)" :entries="s.entries" :started-at="s.startedAt" :ended-at="s.endedAt"
                      :live="newest(i) && !turn.answer.trim()" :working="newest(i)" :status="turn.status" />
      <div v-else-if="s.kind === 'note'" class="msg assistant interim" :class="{ signed: !messenger && s.id === firstNote }" data-part="note">
        <img v-if="!messenger && s.id === firstNote" class="answer-avatar" src="/favicon.svg" alt="" aria-hidden="true">
        <Markdown :text="s.text" />
      </div>
    </template>
    <BrowserCard v-if="messenger" :turn="turn" />
    <LiveShot v-else-if="!turn.done && turn.shot" :turn="turn" />
    <div v-if="typing" class="msg assistant typing" aria-label="typing">
      <span /><span /><span />
    </div>
    <template v-for="p in turn.pending" :key="p.kind === 'approval' ? p.callId : p.qid">
      <ApprovalPrompt v-if="p.kind === 'approval'" :pending="p" :step="stepOf(p.callId)" />
      <QuestionCard v-else :pending="p" />
    </template>
    <div v-for="(n, i) in turn.notices" :key="`n${i}`" class="notice">{{ n }}</div>
    <!-- Every retry is this one line, counting up; what each one hit is its tooltip. -->
    <div v-if="turn.retrying" class="notice retrying" :title="turn.retrying.text">
      Couldn't reach the model. Trying again ({{ turn.retrying.attempt }} of {{ turn.retrying.of }})…</div>
    <div v-if="turn.answer && answerShown && !editing" class="msg assistant answer" :class="{ final: turn.done, streaming: !turn.done, signed: !messenger && !firstNote }"
         :data-seq="questionSeq ?? undefined" data-part="answer">
      <img v-if="!messenger && !firstNote" class="answer-avatar" src="/favicon.svg" alt="" aria-hidden="true">
      <Markdown :text="turn.answer" />
      <span v-if="messenger && myReaction" class="reaction-badge" :title="`You reacted ${myReaction}`">{{ myReaction }}</span>
    </div>
    <OutputCards v-if="turn.outputs.length && !editing" :outputs="turn.outputs" />
    <div v-if="messenger && answerShown && turn.answer && !editing" class="msg-time">
      <time v-if="turn.done && turn.answeredAt" :datetime="new Date(turn.answeredAt).toISOString()"
            :title="full(turn.answeredAt)">{{ clock(turn.answeredAt) }}</time>
    </div>
    <TurnCitations v-if="!messenger && !editing" :turn="turn" />
    <form v-if="editing" class="composer composer-inline answer-edit" @submit.prevent="save">
      <textarea ref="area" v-model="text" class="composer-input" rows="3" aria-label="Edit answer" spellcheck="true"
                @keydown="onKey" @input="fit" />
      <div class="composer-bar">
        <span class="edit-hint">Markdown · Ctrl+Enter saves · Esc cancels</span>
        <span class="grow" />
        <button type="button" class="edit-cancel" @click="editing = false">Cancel</button>
        <button type="submit" class="primary edit-save" :disabled="!text.trim()">Save</button>
      </div>
    </form>
    <TurnError v-for="(e, i) in turn.errors" :key="`e${i}`" :error="e" :turn-id="turn.id" />
    <div v-if="(turn.done ? (turn.answer || rounds || stored) : answerShown && turn.answer) && !editing" class="turn-meta">
      <button v-if="turn.done && turn.answer" type="button" class="icon-btn" :title="copied ? 'Copied' : 'Copy answer'" aria-label="Copy answer" @click="copy">
        <Icon :name="copied ? 'check' : 'copy'" size="1rem" />
      </button>
      <template v-if="turn.done && stored && messenger">
        <button type="button" class="icon-btn" title="Reply to this message" aria-label="Reply" @click="reply"><Icon name="reply" size="1rem" /></button>
        <ReactionPicker :current="myReaction" @pick="react" />
      </template>
      <!-- The chat with Tiny is one persistent conversation: no rewriting, forking or deleting its history. -->
      <template v-if="turn.done && stored && !messenger">
        <button v-if="turn.answer" type="button" class="icon-btn" title="Edit this answer in place" aria-label="Edit answer"
                :disabled="chat.busy" @click="beginEdit"><Icon name="edit" size="1rem" /></button>
        <button type="button" class="icon-btn" title="Fork: a new chat up to this answer, listed under this one" aria-label="Fork from this answer"
                :disabled="chat.busy" @click="fork"><Icon name="fork" size="1rem" /></button>
        <button type="button" class="icon-btn act-danger" title="Delete this answer and everything after it" aria-label="Delete answer"
                :disabled="chat.busy" @click="remove"><Icon name="trash" size="1rem" /></button>
      </template>
      <UsageLine v-if="turn.done && rounds && showWork" :raws="turn.usage" :label="rounds > 1 ? `${rounds} rounds` : undefined" />
    </div>
  </div>
</template>
