// The add/edit server dialog's fields as an edit: only what changed is sent,
// and a credential nobody can see is never sent back as its mask.
import test from 'node:test';
import assert from 'node:assert/strict';
import { editOf, formOf, newArg, newValue } from '../web/src/panels/mcp/server_form.ts';

const LOCAL = {
  name: 'mealie', type: 'local', disabled: false, command: 'npx', cwd: '',
  args: [{ text: '-y', hidden: false }, { text: '--api-key', hidden: false }, { text: '<hidden>', hidden: true }],
  env: [{ name: 'MEALIE_URL', value: 'https://mealie.local' }, { name: 'MEALIE_TOKEN', value: null }],
  url: '', urlHidden: false, transport: 'http', headers: [], identity: null, serve: null, siteIcons: null, hiddenTools: [], bundled: false, otherFields: []
};
const REMOTE = {
  ...LOCAL, type: 'remote', command: '', args: [], env: [], url: 'https://x.example/<hidden>/mcp', urlHidden: true, transport: 'sse',
  headers: [{ name: 'Authorization', value: null }], identity: { header: 'X-User' }
};

test('a form nobody touched changes nothing', () => {
  assert.deepEqual(editOf(formOf(LOCAL), LOCAL), {});
  assert.deepEqual(editOf(formOf(REMOTE), REMOTE), {});
});

test('only what changed is sent, and stored values stay by name or place', () => {
  const f = formOf(LOCAL);
  f.env[0].value = 'https://other.local';
  f.env.push(newValue('NEW', '${TOKEN}'), newValue());
  f.args.splice(1, 0, newArg('--verbose'));
  assert.deepEqual(editOf(f, LOCAL), {
    env: { MEALIE_URL: 'https://other.local', NEW: '${TOKEN}' }, args: ['-y', '--verbose', '--api-key', { keep: 2 }]
  });
  f.env = f.env.filter((r) => r.name !== 'MEALIE_TOKEN');
  assert.equal(editOf(f, LOCAL).env.MEALIE_TOKEN, null);
});

test('typing over a stored value replaces it', () => {
  const f = formOf(REMOTE);
  f.headers[0].value = 'Bearer new';
  f.url = 'https://y.example/mcp';
  f.transport = 'http';
  f.identityHeader = '';
  assert.deepEqual(editOf(f, REMOTE), { url: 'https://y.example/mcp', transport: 'http', headers: { Authorization: 'Bearer new' }, identity: null });
});

test('what cannot be saved is said before it is sent', () => {
  const f = formOf(null);
  assert.throws(() => editOf(f, null), /command/);
  f.command = 'npx';
  f.env = [newValue('A', '1'), newValue('A', '2')];
  assert.throws(() => editOf(f, null), /two variables named A/);
  f.env = [newValue('', '1')];
  assert.throws(() => editOf(f, null), /a name/);
  f.env = [];
  f.serve = '{';
  assert.throws(() => editOf(f, null), /not valid JSON/);
});

test('an argument that is empty on purpose survives an edit to something else', () => {
  const server = { ...LOCAL, command: ' npx', args: [{ text: '--prefix', hidden: false }, { text: '', hidden: false }, { text: '-y', hidden: false }] };
  assert.deepEqual(editOf(formOf(server), server), {});
  const f = formOf(server);
  f.cwd = '/srv';
  assert.deepEqual(editOf(f, server), { cwd: '/srv' });
  f.args.push(newArg(), newArg('--last'));
  assert.deepEqual(editOf(f, server).args, ['--prefix', '', '-y', '--last'], 'a new row left empty is still nothing');
  f.args.splice(1, 1);
  assert.deepEqual(editOf(f, server).args, ['--prefix', '-y', '--last']);
});
