import test from 'node:test';
import assert from 'node:assert/strict';
import { EVENT } from '../shared/events.ts';
import { addUser, applyEvent, beginTurn, createModel, finishTurn } from '../web/src/model/turn_model.ts';
import { threadContents } from '../web/src/chat/assistant/thread_contents.ts';

test('thread media follows the conversation and links follow the Markdown the reader saw', () => {
  const m = createModel();
  const doc = { id: 'doc', filename: 'report.txt', char_len: 1 };
  addUser(m, '[Original](https://example.test/a_(b))', 0, [doc]);
  const turn = beginTurn(m);
  turn.activity.push({ kind: 'note', text: '[Visible][v]\n\n[v]: https://example.test/progress', draft: false });
  turn.activity.push({ kind: 'note', text: 'https://example.test/draft', draft: true });
  turn.outputs.push({ id: 'made', filename: 'output.txt', mime: 'text/plain', size: 12 });
  applyEvent(m, { type: EVENT.TEXT, delta: '[Newest](https://example.test/a_(b)) and `https://example.test/code`' });
  finishTurn(m);
  addUser(m, 'A picture', 3, [], [{ mime: 'image/png', data: 'AA' }]);
  const shown = threadContents(m.items, true);
  assert.deepEqual(shown.attachments.map(({ kind }) => kind), ['image', 'output', 'document']);
  assert.deepEqual(shown.links.map(({ url, title }) => [url, title]), [
    ['https://example.test/a_(b)', 'Newest'], ['https://example.test/progress', 'Visible']
  ]);
  assert.equal(threadContents(m.items, false).links.length, 1);
});
