// The transcript model (web/src/chat/turn_model.ts) draws a live stream and a
// reopened chat through one path. The invariant that matters: the turn a live
// stream builds and the one replayed from the stored messages are the same,
// timings aside.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EVENT } from '../shared/events.ts';
import {
  createModel, applyEvent, replay, finishTurn, beginTurn, statusOf, tally, questionSeqs, adoptSeqs, segments,
  type Model, type Turn, type Segment, type StreamEvent, type StoredMessage
} from '../web/src/model/turn_model.ts';

function live(events: StreamEvent[]): Model {
  const m = createModel();
  let t = 1000;
  for (const ev of events) applyEvent(m, ev, (t += 100));
  finishTurn(m, (t += 100));
  return m;
}

function replayed(messages: StoredMessage[]): Model {
  const m = createModel();
  replay(m, messages);
  return m;
}

/** What is drawn, without what only a watched turn can know (timings) or bookkeeping ids. */
function drawn(m: Model) {
  return m.items.map((item) => {
    if (item.kind !== 'turn') {
      // When a message was sent is a timing, like a turn's: a live one is now, a stored one is its row's.
      const { id, at, ...rest } = item as Record<string, unknown>;
      return rest;
    }
    return {
      answer: item.answer,
      notices: item.notices,
      errors: item.errors,
      usage: item.usage,
      activity: item.activity.map((e) => {
        if (e.kind === 'reasoning') return { kind: e.kind, text: e.text };
        if (e.kind === 'note') return { kind: e.kind, text: e.text };
        if (e.kind === 'usage') return { kind: e.kind, raw: e.raw };
        return { kind: e.kind, id: e.id, name: e.name, arg: e.arg, args: e.args, result: e.result, error: e.error, compacted: e.compacted, state: e.state };
      })
    };
  });
}

const usage = { prompt_tokens: 10, completion_tokens: 5 };

const imageReceipt = { imageRequest: 'generate_image', input_tokens: 40, output_tokens: 900 };

const CASES: { name: string, events: StreamEvent[], messages: StoredMessage[] }[] = [
  {
    name: 'a plain answer',
    events: [
      { type: EVENT.USER, content: 'hi', seq: 1, docs: [], images: [] },
      { type: EVENT.TEXT, delta: 'Hel' }, { type: EVENT.TEXT, delta: 'lo' },
      { type: EVENT.USAGE, usage }
    ],
    messages: [
      { role: 'user', content: 'hi', seq: 1 },
      { role: 'assistant', content: 'Hello', usage }
    ]
  },
  {
    name: 'reasoning, a tool, then the answer',
    events: [
      { type: EVENT.USER, content: 'weather?', seq: 1, docs: [], images: [] },
      { type: EVENT.REASONING, delta: 'look ' }, { type: EVENT.REASONING, delta: 'it up' },
      { type: EVENT.TOOL_CALL, id: 'c1', name: 'web__search', args: { q: 'weather' } },
      { type: EVENT.USAGE, usage },
      { type: EVENT.TOOL_RESULT, id: 'c1', result: 'sunny' },
      { type: EVENT.TEXT, delta: 'It is sunny.' },
      { type: EVENT.USAGE, usage }
    ],
    messages: [
      { role: 'user', content: 'weather?', seq: 1 },
      { role: 'assistant', content: '', reasoning: 'look it up', tool_calls: [{ id: 'c1', function: { name: 'web__search', arguments: '{"q":"weather"}' } }], usage },
      { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
      { role: 'assistant', content: 'It is sunny.', usage }
    ]
  },
  {
    name: 'narration before a tool is demoted into the activity',
    events: [
      { type: EVENT.USER, content: 'do it', seq: 1, docs: [], images: [] },
      { type: EVENT.TEXT, delta: 'Let me check.' },
      { type: EVENT.TOOL_CALL, id: 'c1', name: 'read_document', args: { id: 'd1' } },
      { type: EVENT.TOOL_RESULT, id: 'c1', result: 'Error: missing' },
      { type: EVENT.TEXT, delta: 'Done.' }
    ],
    messages: [
      { role: 'user', content: 'do it', seq: 1 },
      { role: 'assistant', content: 'Let me check.', tool_calls: [{ id: 'c1', function: { name: 'read_document', arguments: '{"id":"d1"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'Error: missing' },
      { role: 'assistant', content: 'Done.' }
    ]
  },
  {
    name: 'whitespace beside tool calls is not prose',
    events: [
      { type: EVENT.USER, content: 'x', seq: 1, docs: [], images: [] },
      { type: EVENT.TEXT, delta: '\n\n' },
      { type: EVENT.TOOL_CALL, id: 'c1', name: 'a', args: {} },
      { type: EVENT.TOOL_RESULT, id: 'c1', result: 'ok', compacted: true },
      { type: EVENT.TEXT, delta: 'fine' }
    ],
    messages: [
      { role: 'user', content: 'x', seq: 1 },
      { role: 'assistant', content: '\n\n', tool_calls: [{ id: 'c1', function: { name: 'a', arguments: '' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok', compacted: true },
      { role: 'assistant', content: 'fine' }
    ]
  },
  {
    name: 'an approval, then a denial',
    events: [
      { type: EVENT.USER, content: 'write', seq: 1, docs: [], images: [] },
      { type: EVENT.TOOL_CALL, id: 'c1', name: 'fs__write', args: { path: '/a' } },
      { type: EVENT.APPROVAL, id: 'c1', name: 'fs__write', args: { path: '/a' } },
      { type: EVENT.APPROVAL_DONE, id: 'c1', name: 'fs__write', decision: 'allow' },
      { type: EVENT.TOOL_RESULT, id: 'c1', result: 'written' },
      { type: EVENT.TOOL_CALL, id: 'c2', name: 'fs__write', args: { path: '/b' } },
      { type: EVENT.APPROVAL, id: 'c2', name: 'fs__write', args: { path: '/b' } },
      { type: EVENT.APPROVAL_DONE, id: 'c2', name: 'fs__write', decision: 'deny' },
      { type: EVENT.TOOL_RESULT, id: 'c2', result: 'The user declined this call to "fs__write", so it was not run.' },
      { type: EVENT.TEXT, delta: 'One done.' }
    ],
    messages: [
      { role: 'user', content: 'write', seq: 1 },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs__write', arguments: '{"path":"/a"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'written' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'fs__write', arguments: '{"path":"/b"}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: 'The user declined this call to "fs__write", so it was not run.' },
      { role: 'assistant', content: 'One done.' }
    ]
  },
  {
    name: 'steering mid-run closes the turn above it',
    events: [
      { type: EVENT.USER, content: 'first', seq: 1, docs: [], images: [] },
      { type: EVENT.TOOL_CALL, id: 'c1', name: 'a', args: {} },
      { type: EVENT.TOOL_RESULT, id: 'c1', result: 'r' },
      { type: EVENT.USER, content: 'also this', seq: 4, docs: [], images: [] },
      { type: EVENT.TEXT, delta: 'Both.' }
    ],
    messages: [
      { role: 'user', content: 'first', seq: 1 },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'a', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'r' },
      { role: 'user', content: 'also this', seq: 4 },
      { role: 'assistant', content: 'Both.' }
    ]
  },
  {
    name: 'image usage survives replay without changing the model reply',
    events: [
      { type: EVENT.USER, content: 'draw', seq: 1 },
      { type: EVENT.TOOL_CALL, id: 'draw', name: 'generate_image', args: {} },
      { type: EVENT.USAGE, usage },
      { type: EVENT.TOOL_RESULT, id: 'draw', result: 'ok' },
      { type: EVENT.USAGE, usage: imageReceipt },
      { type: EVENT.TEXT, delta: 'Done' }, { type: EVENT.USAGE, usage }
    ],
    messages: [
      { role: 'user', content: 'draw', seq: 1 },
      { role: 'assistant', content: '', tool_calls: [{ id: 'draw', function: { name: 'generate_image', arguments: '{}' } }], usage },
      { role: 'tool', tool_call_id: 'draw', content: 'ok', usage: imageReceipt },
      { role: 'assistant', content: 'Done', usage }
    ]
  }
];

for (const c of CASES) {
  test(`live and replayed agree: ${c.name}`, () => {
    assert.deepEqual(drawn(live(c.events)), drawn(replayed(c.messages)));
  });
}

test('the answer is only the prose still standing at the end', () => {
  const m = live(CASES[2]!.events);
  const turn = m.items[1];
  assert.equal(turn?.kind, 'turn');
  if (turn?.kind !== 'turn') return;
  assert.equal(turn.answer, 'Done.');
  assert.deepEqual(turn.activity.filter((e) => e.kind === 'note').map((e) => e.kind === 'note' && e.text), ['Let me check.']);
  assert.equal(turn.status, null);
});

test('approvals and questions are pending until the server settles them', () => {
  const m = createModel();
  beginTurn(m);
  applyEvent(m, { type: EVENT.TOOL_CALL, id: 'c1', name: 'fs__write', args: { path: '/a' } });
  applyEvent(m, { type: EVENT.APPROVAL, id: 'c1', name: 'fs__write' });
  assert.equal(m.cur?.pending.length, 1);
  assert.equal(m.cur?.status, 'Waiting for your approval');
  applyEvent(m, { type: EVENT.APPROVAL_DONE, id: 'c1', decision: 'allow' });
  assert.equal(m.cur?.pending.length, 0);

  applyEvent(m, { type: EVENT.TOOL_CALL, id: 'c2', name: 'ask_user', args: { question: 'which?' } });
  applyEvent(m, { type: EVENT.QUESTION, id: 'q1', question: 'which?', choices: ['a', 'b'], allowFreeText: true, deadline: null });
  const q = m.cur?.pending[0];
  assert.equal(q?.kind, 'question');
  assert.equal(q?.kind === 'question' && q.callId, 'c2');
  applyEvent(m, { type: EVENT.QUESTION_DONE, id: 'q1', status: 'timeout' });
  assert.equal(m.cur?.pending.length, 0);
  const s = m.cur?.activity.find((e) => e.kind === 'tool' && e.id === 'c2');
  assert.equal(s?.kind === 'tool' && s.state, 'no answer');
});

test('a turn begun in anticipation leaves nothing behind when nothing landed in it', () => {
  const m = createModel();
  beginTurn(m);
  applyEvent(m, { type: EVENT.CHAT, id: 'abc', title: 'T' });
  applyEvent(m, { type: EVENT.USER, content: 'queued follow-up' });
  finishTurn(m);
  assert.deepEqual(m.items.map((i) => i.kind), ['user']);
  assert.deepEqual(m.chat, { id: 'abc', title: 'T' });
});

test('an error mid-turn stays with its turn, which still settles', () => {
  const m = live([
    { type: EVENT.USER, content: 'go', seq: 1, docs: [], images: [] },
    { type: EVENT.TOOL_CALL, id: 'c1', name: 'a', args: {} },
    { type: EVENT.ERROR, error: 'Stopped.' }
  ]);
  const turn = m.items[1];
  assert.equal(turn?.kind === 'turn' && turn.errors[0]?.text, 'Stopped.');
  const s = turn?.kind === 'turn' ? turn.activity[0] : undefined;
  assert.equal(s?.kind === 'tool' && s.state, 'stopped');
});

test('retries are one line that counts up, and a failure leaves only its error', () => {
  const m = createModel();
  beginTurn(m, 1000);
  applyEvent(m, { type: EVENT.USER, content: 'go', seq: 1, docs: [], images: [] }, 1001);
  for (const attempt of [1, 2, 3]) {
    applyEvent(m, { type: EVENT.NOTICE, text: `Network error (fetch failed) — retrying (${attempt}/4).`, retry: { attempt, of: 4 } }, 1001 + attempt);
  }
  const turn = m.cur;
  assert.equal(turn?.notices.length, 0, 'retries are not notices');
  assert.deepEqual(turn?.retrying && { attempt: turn.retrying.attempt, of: turn.retrying.of }, { attempt: 3, of: 4 });
  assert.equal(turn?.status, 'Reconnecting…');
  applyEvent(m, { type: EVENT.ERROR, error: "Couldn't connect to m", detail: 'fetch failed (127.0.0.1:1)', kind: 'connection' }, 1010);
  finishTurn(m, 1011);
  const done = m.items.find((i) => i.kind === 'turn');
  assert.equal(done?.kind === 'turn' && done.retrying, null);
  assert.deepEqual(done?.kind === 'turn' && done.errors, [{ text: "Couldn't connect to m", detail: 'fetch failed (127.0.0.1:1)', kind: 'connection' }]);
});

test('the model answering after a retry clears the retry line', () => {
  const m = createModel();
  beginTurn(m, 1000);
  applyEvent(m, { type: EVENT.NOTICE, text: 'Provider returned 503 — retrying in 1.0s (1/4).', retry: { attempt: 1, of: 4 } }, 1001);
  applyEvent(m, { type: EVENT.QUEUE, items: [] }, 1002);
  assert.ok(m.cur?.retrying, 'a queue change is not the model answering');
  applyEvent(m, { type: EVENT.TEXT, delta: 'Hi' }, 1003);
  assert.equal(m.cur?.retrying, null);
  assert.notEqual(m.cur?.status, 'Reconnecting…');
});

test('the status line names what a tool does when its name says so', () => {
  assert.equal(statusOf('tinysearch__web_search', { q: 'x' }), 'Searching…');
  assert.equal(statusOf('search_chats', {}), 'Searching your chats…');
  assert.equal(statusOf('read_document', { id: 'report.pdf' }), 'Reading report.pdf…');
  assert.equal(statusOf('read_pages', { items: [{ url: 'example.org' }] }), statusOf('read_pages', { url: 'example.org' }));
  assert.equal(statusOf('read_pages', { items: [{ nested: true }] }), statusOf('read_pages'));
  assert.equal(statusOf('ask_user', {}), 'Waiting for your answer');
  assert.equal(statusOf('srv__frobnicate', {}), 'Using frobnicate…');
});

test('narration demoted after its round\'s usage goes back where it was spoken', () => {
  const m = live([
    { type: EVENT.USER, content: 'x', seq: 1, docs: [], images: [] },
    { type: EVENT.REASONING, delta: 'hm' },
    { type: EVENT.TEXT, delta: 'Let me look.' },
    { type: EVENT.USAGE, usage },
    { type: EVENT.TOOL_CALL, id: 'c1', name: 'a', args: {} },
    { type: EVENT.TOOL_RESULT, id: 'c1', result: 'r' },
    { type: EVENT.TEXT, delta: 'Done.' }
  ]);
  const turn = m.items[1];
  assert.deepEqual(turn?.kind === 'turn' && turn.activity.map((e) => e.kind), ['reasoning', 'note', 'usage', 'tool']);
});

/* ---------- history actions ---------- */

const twoRounds: StoredMessage[] = [
  { role: 'user', seq: 0, content: 'one', images: [{ mime: 'image/png', data: 'AA==' }] },
  { role: 'assistant', seq: 1, content: '', tool_calls: [{ id: 'c1', function: { name: 'search', arguments: '{}' } }] },
  { role: 'tool', seq: 2, tool_call_id: 'c1', content: 'found' },
  { role: 'assistant', seq: 3, content: 'first answer' },
  { role: 'user', seq: 4, content: 'two' },
  { role: 'assistant', seq: 5, content: 'second answer' }
];

test('a stretch of the transcript is counted as questions, answers, tool calls and files', () => {
  const m = replayed(twoRounds);
  assert.deepEqual(tally(m.items), { questions: 2, answers: 2, toolCalls: 1, documents: 0, images: 1 });
  assert.deepEqual(tally(m.items.slice(2)), { questions: 1, answers: 1, toolCalls: 0, documents: 0, images: 0 });
});

test('each answer is tied to the stored question above it', () => {
  const m = replayed(twoRounds);
  const seqs = questionSeqs(m);
  assert.deepEqual(m.items.map((it) => seqs.get(it.id)), [0, 0, 4, 4]);
});

test('a live view takes the stored seqs afterwards, unless it disagrees on how many questions there are', () => {
  const m = live([
    { type: EVENT.USER, content: 'one' }, { type: EVENT.TEXT, delta: 'a' }, { type: EVENT.DONE },
    { type: EVENT.USER, content: 'two' }, { type: EVENT.TEXT, delta: 'b' }, { type: EVENT.DONE }
  ]);
  assert.deepEqual([...questionSeqs(m).values()], [null, null, null, null]);
  assert.equal(adoptSeqs(m, [0, 3, 6]), false);
  assert.deepEqual([...questionSeqs(m).values()], [null, null, null, null], 'nothing changed');
  assert.equal(adoptSeqs(m, [0, 3]), true);
  assert.deepEqual([...questionSeqs(m).values()], [0, 0, 3, 3]);
});

/* ---------- segments: the work folded between what the model said along the way ---------- */

const ON = { updates: true };
const turnOf = (m: Model) => m.items.find((i): i is Turn => i.kind === 'turn')!;
/** A segment as the page shows it: notes by their text, runs by what is in them. */
const shape = (segs: Segment[]) => segs.map((s) => (s.kind === 'note' ? s.text : s.entries.map((e) => (e.kind === 'tool' ? e.id : e.kind))));

const narrated: StreamEvent[] = [
  { type: EVENT.USER, content: 'fix it', seq: 1, docs: [], images: [] },
  { type: EVENT.REASONING, delta: 'hmm' },
  { type: EVENT.TOOL_CALL, id: 'c1', name: 'read', args: {} },
  { type: EVENT.TOOL_RESULT, id: 'c1', result: 'x' },
  { type: EVENT.TEXT, delta: 'Found the loader; checking the tests next.' },
  { type: EVENT.USAGE, usage },
  { type: EVENT.TOOL_CALL, id: 'c2', name: 'read', args: {} },
  { type: EVENT.TOOL_RESULT, id: 'c2', result: 'y' },
  { type: EVENT.TEXT, delta: 'Fixed.' }
];

test('a turn\'s work is split where the model spoke, in the order it happened', () => {
  const m = live(narrated);
  const turn = turnOf(m);
  assert.equal(turn.answer, 'Fixed.');
  // The round's usage landed after its prose: it stays with the work before, not a run of its own.
  assert.deepEqual(shape(segments(turn, ON)), [['reasoning', 'c1', 'usage'], 'Found the loader; checking the tests next.', ['c2']]);
});

test('a turn with nothing said along the way is one run, as before', () => {
  const m = live(CASES[1].events);
  assert.deepEqual(shape(segments(turnOf(m), ON)), [['reasoning', 'c1', 'usage', 'usage']]);
});

test('a live run is timed from the turn\'s start, then from what was said before it', () => {
  // live() steps the clock by 100ms per event, from 1100 (the question); the
  // turn opens with its first event, as beginTurn opens it on a send.
  const segs = segments(turnOf(live(narrated)), ON);
  const [first, , second] = segs;
  assert.ok(first.kind === 'work' && second.kind === 'work');
  assert.equal(first.startedAt, 1200, 'the turn');
  assert.equal(first.endedAt, 1400, 'c1\'s result');
  assert.equal(second.startedAt, 1700, 'the note, demoted as c2 was called');
  assert.equal(second.endedAt, 1800, 'c2\'s result');
});

test('a reopened chat times its runs from the stored messages', () => {
  const m = replayed([
    { role: 'user', content: 'fix it', seq: 1, at: 10_000 },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{}' } }], at: 12_000 },
    { role: 'tool', tool_call_id: 'c1', content: 'x', at: 52_000 },
    { role: 'assistant', content: 'Found it.', tool_calls: [{ id: 'c2', function: { name: 'read', arguments: '{}' } }], at: 60_000 },
    { role: 'tool', tool_call_id: 'c2', content: 'y', at: 135_000 },
    { role: 'assistant', content: 'Fixed.', at: 140_000 }
  ]);
  const turn = turnOf(m);
  assert.equal(turn.answeredAt, 140_000, 'the answer keeps its own time, not the note\'s');
  const segs = segments(turn, ON);
  assert.deepEqual(shape(segs), [['c1'], 'Found it.', ['c2']]);
  assert.deepEqual(segs.filter((s) => s.kind === 'work').map((s) => [s.startedAt, s.endedAt]), [[10_000, 52_000], [60_000, 135_000]]);
});

test('while working after something was said, a fresh run carries the status line', () => {
  const m = createModel();
  let t = 1000;
  for (const ev of narrated.slice(0, 5)) applyEvent(m, ev, (t += 100));
  applyEvent(m, { type: EVENT.REASONING, delta: 'next' }, (t += 100));
  const turn = turnOf(m);
  assert.deepEqual(shape(segments(turn, ON)), [['reasoning', 'c1'], 'Found the loader; checking the tests next.', ['reasoning']]);
  // Before anything lands in it (a notice ended the prose), the run is there already, empty.
  const m2 = createModel();
  t = 1000;
  for (const ev of narrated.slice(0, 5)) applyEvent(m2, ev, (t += 100));
  applyEvent(m2, { type: EVENT.NOTICE, text: 'Context compacted.' }, (t += 100));
  const segs = segments(turnOf(m2), ON);
  assert.deepEqual(shape(segs), [['reasoning', 'c1'], 'Found the loader; checking the tests next.', []]);
  assert.deepEqual(segs.at(-1), { kind: 'work', id: 'live', entries: [], startedAt: 1600, endedAt: null });
});

test('late usage alone never adds an activity row above a streaming answer', () => {
  const model = createModel();
  const turn = beginTurn(model);
  applyEvent(model, { type: EVENT.TEXT, delta: 'A reply.' });
  assert.deepEqual(segments(turn), []);
  applyEvent(model, { type: EVENT.USAGE, usage: {} });
  assert.deepEqual(segments(turn), []);
  finishTurn(model);
  assert.deepEqual(segments(turn), []);
});

test('with progress updates on, every note stays where it streamed, whatever its length or place', () => {
  const planning = 'The user wants to know what my system prompt says. I should summarize its key points rather than quoting it verbatim.\n\nLet me pull out the main themes:\n\n- My role\n- Tools';
  const m = replayed([
    { role: 'user', content: 'what does your system prompt say', seq: 1 },
    { role: 'assistant', content: planning, tool_calls: [{ id: 'c1', function: { name: 'read_document', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'Error: no document' },
    { role: 'assistant', content: 'Here is what it tells me.' }
  ]);
  assert.deepEqual(shape(segments(turnOf(m), ON)), [planning, ['c1']], 'it streamed as the answer: it does not vanish into the work');
});

test('with progress updates off, the whole turn\'s work is one run, notes and all', () => {
  const m = live(narrated);
  const segs = segments(turnOf(m));
  assert.deepEqual(shape(segs), [['reasoning', 'c1', 'note', 'usage', 'c2']]);
  assert.deepEqual(segs.map((s) => s.kind === 'work' && [s.startedAt, s.endedAt]), [[1200, 1800]], 'timed from the turn\'s start to its last step');
  // An assistant thread folds what it said along the way the same way.
  const thread = replayed([
    { role: 'user', content: 'when does it ship?', seq: 1 },
    { role: 'assistant', content: 'On it, checking the tracker.', tool_calls: [{ id: 'c1', function: { name: 'tracker__search', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'due 2026-12-25' },
    { role: 'assistant', content: 'It ships Friday.' }
  ]);
  assert.deepEqual(shape(segments(turnOf(thread))), [['note', 'c1']]);
});

test('an assistant\'s message along the way stands on its own; the draft its message pass rewrote stays work', () => {
  const m = replayed([
    { role: 'user', content: 'when does it ship?', seq: 1 },
    { role: 'assistant', content: 'On it, checking the tracker.', tool_calls: [{ id: 'c1', function: { name: 'tracker__search', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'due 2026-12-25' },
    { role: 'assistant', content: '## Status\n\n- due Friday\n- no blockers' },
    { role: 'assistant', content: 'It ships Friday.' }
  ]);
  const turn = turnOf(m);
  assert.equal(turn.answer, 'It ships Friday.');
  assert.deepEqual(shape(segments(turn, ON)), ['On it, checking the tracker.', ['c1', 'note']]);
});
