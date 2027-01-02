import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store/index.ts';
import { attachmentNote } from '../shared/attachment_note.ts';
import { digest } from '../server/chat/compact.ts';
import { callExpand } from '../server/tools/context_tool.ts';
import { callReadDocument } from '../server/tools/document_tool.ts';
import { callSearchChats } from '../server/tools/chat_search_tool.ts';
import { manageAutomation } from '../server/automations/automation.ts';
import { callManageAssistant } from '../server/assistant/assistant_tool.ts';
import { shortRef, resolveRef } from '../server/tools/references.ts';
import { buildBackup, importBackup } from '../server/transfer/backup.ts';

function setup(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const chatId = store.chats.create({}, null).id;
  return { store, chatId };
}

test('document defaults follow only one current attachment and never replace explicit IDs', async t => {
  const ctx = setup(t);
  const { store, chatId } = ctx;
  const add = (...docs) => store.messages.add(chatId, {role:'user', content:'Read'+docs.map(attachmentNote).join('')});
  const first = store.documents.add(chatId,{filename:'report.txt',content:'original'});
  const next = store.documents.add(chatId,{filename:'report.txt',content:'revision'});
  const foreign = store.documents.add(store.chats.create({},null).id,{filename:'report.txt',content:'private'});
  add(first);
  assert.match(await callReadDocument({},ctx),/original/);
  add(next);
  assert.match(await callReadDocument({},ctx),/revision/);
  assert.match(await callReadDocument({document_id:first.id},ctx),/original/);
  for (const id of ['',null,'missing',foreign.id,[next.id]]) assert.match(await callReadDocument({document_id:id},ctx),/^Error/);
  for (const docs of [[first,next],[],[foreign]]) {
    add(...docs);
    assert.match(await callReadDocument({},ctx),/^Error/);
  }
  add(first);
  store.messages.add(chatId,{role:'user',content:'scheduled',origin:{name:'job'}});
  assert.match(await callReadDocument({},ctx),/^Error/);
});

test('short artifact references are scoped and the hints survive forks and backup restore', t => {
  const { store, chatId } = setup(t);
  const content = 'first\n'.repeat(800)+'hidden needle\n'+'last\n'.repeat(800);
  const id = store.messages.addArtifact(chatId,{toolName:'read_document',content});
  const stub = digest({id,content});
  store.messages.add(chatId,{role:'user',content:'Read'});
  store.messages.add(chatId,{role:'assistant',tool_calls:[{id:'one',type:'function',function:{name:'read_document',arguments:'{}'}}]});
  const seq = store.messages.add(chatId,{role:'tool',tool_call_id:'one',content,artifact_id:id,stub_text:stub});
  const check = (db,chat) => {
    const row = db.messages.list(chat).at(-1);
    const ref = /expand_context\("([a-f0-9]{10})"/.exec(row.stub_text)[1];
    assert.equal(ref,row.artifact_id.slice(0,10));
    assert.ok(row.stub_text.includes('artifact '+row.artifact_id+' ·'));
    assert.match(callExpand({artifact_id:ref,grep:'needle'},{store:db,chatId:chat}),/hidden needle/);
  };
  check(store,chatId);
  const fork = store.chats.fork(chatId,seq,{userId:null,withFiles:false}).chat.id;
  check(store,fork);
  assert.match(callExpand({artifact_id:id.slice(0,10)},{store,chatId:fork}),/^Error/);
  const file = buildBackup(store,[store.chats.byId(chatId)],{userId:null,app:'test',parts:{folders:true,automations:true,preferences:null}});
  const target = new Store(':memory:');
  t.after(()=>target.close());
  importBackup(target,JSON.parse(JSON.stringify(file)),{userId:null,folders:true,automations:true,instructions:false,themeAllowed:null});
  check(target,chatId);
});

test('an ambiguous or foreign ref never resolves by position', () => {
  const row = {id:'item'};
  const ref = shortRef('task',row.id);
  assert.equal(resolveRef('task',[row,{id:ref}],ref),undefined);
  assert.equal(resolveRef('task',[row],shortRef('assistant',row.id)),undefined);
  assert.equal(resolveRef('task',[],ref),undefined);
});

test('automation refs survive reordering, retain ownership and apply individual schedule changes', async t => {
  const ctx = setup(t);
  const call = args => manageAutomation(args,ctx);
  const make = async name => JSON.parse(await call({action:'create',name,cron:'0 7 * * *',timezone:'UTC',prompt:'sample',enabled:false}));
  const a = await make('one');
  await make('two');
  const update = patch => call({action:'update',id:a.ref,...patch});
  assert.equal(JSON.parse(await update({cron:'0 8 * * *'})).cron,'0 8 * * *');
  const changed = JSON.parse(await update({timezone:'Europe/Budapest'}));
  assert.deepEqual([changed.id,changed.timezone,changed.cron,changed.enabled],[a.id,'Europe/Budapest','0 8 * * *',false]);
  await assert.rejects(update({enabled:'false'}),/boolean/);
  await assert.rejects(update({timezone:'unknown-place'}),/timezone/);
  assert.match(await update({}),/^Error/);
  const remove = {action:'delete',id:a.ref};
  assert.match(await manageAutomation(remove,{...ctx,unattended:true}),/^Error/);
  assert.match(await manageAutomation(remove,{...ctx,chatId:ctx.store.chats.create({},'someone').id}),/^Error/);
  assert.match(await call(remove),/^Deleted/);
  assert.match(await call(remove),/^Error/);
});

test('assistant list offers only enabled, permitted model IDs and safe labels', async t => {
  const {store} = setup(t);
  const config = {authMode:'trusted-header',access:{roles:{user:{features:['chat','model-picker','image-create'],models:['writer','retired']}}},
    models:[{id:'writer',model:'provider-secret',label:'Budget'},{id:'blocked',model:'private'},{id:'retired',model:'old',enabled:false}],
    imageGeneration:{models:[{id:'art',model:'provider-art',label:'Studio'},{id:'off',model:'old',enabled:false}]}};
  const deps = {store,cfg:()=>config,roleOf:()=>'user',automations:()=>false,rearm:()=>{}};
  const call = args => callManageAssistant(args,deps);
  const list = await call({action:'list'});
  assert.match(list,/writer.*Budget.*art.*Studio/);
  assert.doesNotMatch(list,/blocked|retired|provider-|"off"/);
  for (const choice of [{model:'blocked'},{imageModel:'off'}])
    assert.match(await call({action:'create',definition:{name:'Test',...choice}}),/^Error/);
  const made = await call({action:'create',definition:{name:'Test',model:'writer',imageModel:'art'}});
  const id = made.match(/assistant:[a-f0-9]+/)[0];
  assert.match(await call({action:'update',id,definition:{name:'New'}}),/Updated New/);
  config.access.roles.user.features = ['chat'];
  assert.doesNotMatch(await call({action:'list'}),/writer|Studio|image model: art/);
});

test('missing chat cannot fall back to a local owner for chat search or automation lookup', async t => {
  const {store} = setup(t);
  const ctx = {store,chatId:'missing',searchAs:['chat']};
  assert.match(await callSearchChats({query:'hello'},ctx),/^Error/);
  await assert.rejects(manageAutomation({action:'list'},ctx),/current chat/);
});

test('chat search keeps attachment names without inviting reads from a different conversation', async t => {
  const ctx = setup(t);
  const question = 'A sample' + attachmentNote({id:'other-doc',filename:'notes.txt',char_len:5});
  const retrieval = { search: async () => [{question,chatId:'other',answer:'Found'}] };
  const out = await callSearchChats({query:'sample'},{...ctx,searchAs:['chat'],retrieval});
  assert.match(out,/notes.txt/);
  assert.doesNotMatch(out,/read_document|other-doc/);
});
