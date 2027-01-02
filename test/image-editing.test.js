import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, toWire } from '../server/store/index.ts';
import { generateImage, imageUsage } from '../server/files/image_generation.ts';
import { imageRun, editImageToolDef } from '../server/tools/image_tool.ts';
import { generateImageToolDef } from '../server/tools/output_tool.ts';
import { configProblems, DEFAULTS } from '../server/config/config.ts';
import { fromConfig, buildPatch } from '../web/src/panels/settings/draft.ts';
import { checkDefinition, mergeDefinition } from '../server/assistant/definition.ts';
import { resolveAssistant } from '../server/assistant/assistant.ts';
import { EDIT_IMAGE, GENERATE_IMAGE, IMAGE_APIS, imageModel } from '../shared/image_models.ts';
import { providerModels } from '../server/config/provider_models.ts';
import { settingsRoutes } from '../server/routes/settings.ts';
import { parseOutputNotes } from '../shared/output_note.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const raster = { mime: 'image/png', data: Buffer.from(png,'base64') };
const entry = { id: 'art', api: 'images', model: 'paint', maxReferences: 2, sizes: ['1024x1024'], qualities: ['high'], defaults: { quality: 'high' } };
const imageGeneration = { defaultModel: 'art', models: [entry] };
const cfg = { ...DEFAULTS, imageGeneration };
const handles = run => run.sourceNote?.match(/img_[a-f0-9]+/g) ?? [];

test('the editor, config and assistant overrides agree on image models and off vs inherit', () => {
  assert.deepEqual(configProblems(cfg), []);
  const draft = fromConfig(cfg);
  assert.deepEqual(buildPatch(draft,{admin:true,lockedKeys:new Set()}).imageGeneration,imageGeneration);
  const shown = {...imageGeneration,showResults:true};
  assert.deepEqual(configProblems({...cfg,imageGeneration:shown}), []);
  assert.deepEqual(buildPatch(fromConfig({...cfg,imageGeneration:shown}),{admin:true,lockedKeys:new Set()}).imageGeneration,shown);
  assert.ok(!('imageGeneration' in buildPatch(draft,{admin:true,lockedKeys:new Set(['imageGeneration'])})));
  for (const bad of [{model:'mixed'}, {defaultModel:'unknown'}, {models:[entry,entry]}, {approval:'sometimes'},
    ...[{maxReferences:-1},{maxReferences:20},{api:'other'},{defaults:{quality:'low'}},{formats:['svg']},{connector:'missing'},{key:'secret'}].map(p=>({models:[{...entry,...p}]}))])
    assert.match(configProblems({...cfg,imageGeneration:{...imageGeneration,...bad}}).join(),/imageGeneration/);
  const a = { def: {name:'Artist',imageModel:null} };
  const defaults = { assistantDefaults:{imageModel:'art'} };
  assert.equal(imageModel(imageGeneration,resolveAssistant(a,defaults).imageModel),undefined);
  a.def = mergeDefinition(a.def,checkDefinition({imageModel:'inherit'},{partial:true}).def);
  assert.equal(resolveAssistant(a,defaults).imageModel,'art');
  assert.equal(imageModel(imageGeneration,'missing'),undefined);
  assert.equal(imageModel({model:'original'}).model,'original');
});

async function provider(t) {
  const calls = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const type = req.headers['content-type'] || '';
    const body = type.includes('multipart') ? await new Response(bytes,{headers:{'content-type':type}}).formData() : bytes.length ? JSON.parse(bytes) : {};
    if (req.url.endsWith('chat/completions') && body.model === 'writer') {
      calls.push({ chat: body });
      const tool = body.tools?.find(t => t.function.name === EDIT_IMAGE);
      const draw = body.messages.some(m => m.role === 'user' && m.content === 'Draw a fox') && !body.messages.some(m => m.role === 'tool');
      const delta = draw ? { tool_calls:[{index:0,id:'draw',type:'function',function:{name:GENERATE_IMAGE,arguments:JSON.stringify({prompt:'A fox'})}}] }
        : tool && body.messages.at(-2)?.role === 'user' && /selected upload/.test(body.messages.at(-1).content)
        ? { tool_calls:[{index:0,id:'edit',type:'function',function:{name:EDIT_IMAGE,arguments:JSON.stringify({prompt:'Make blue'})}}] }
        : { content:'Finished' };
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: ' + JSON.stringify({choices:[{delta}]}) + '\n\ndata: [DONE]\n\n');
      return;
    }
    if (!req.url.endsWith('/models')) calls.push({ url:req.url, body });
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({data:[{b64_json:png,encrypted_edit_state:'opaque',image_edit_details:[{data:'opaque'}]}],
      usage:{cost:0.02, input_tokens:42, output_tokens:700, total_tokens:742,
        input_tokens_details:{image_tokens:35,text_tokens:7},output_tokens_details:{image_tokens:690},private_field:'opaque'}, choices:[{message:{images:[{image_url:{url:'data:image/png;base64,'+png}}]}}] }));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  return { calls, baseUrl:'http://127.0.0.1:'+server.address().port+'/v1' };
}

test('every configured transport sends the sources in order and uses its declared defaults', async t => {
  const {calls,baseUrl} = await provider(t);
  const second = { ...raster, data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64') };
  for (const api of IMAGE_APIS) {
    const out = await generateImage({...cfg,baseUrl,imageGeneration:{...imageGeneration,models:[{...entry,api}]}}, 'test', {references:[raster,second]});
    const {url,body} = calls.at(-1);
    assert.deepEqual(out.data,raster.data);
    assert.equal(out.cost,0.02);
    if (api === 'images') {
      assert.equal(url,'/v1/images/edits');
      assert.equal(body.get('quality'),'high');
      assert.equal(body.getAll('image[]').length,2);
      for (const [i,file] of body.getAll('image[]').entries()) assert.deepEqual(Buffer.from(await file.arrayBuffer()),[raster,second][i].data);
    } else {
      const inputs = api === 'references' ? body.input_references : body.messages[0].content.slice(1);
      assert.deepEqual(inputs.map(i=>i.image_url.url),[raster,second].map(r=>'data:image/png;base64,'+r.data.toString('base64')));
    }
  }
});

test('references are scoped and single-use approvals bind inputs. Edits preserve originals and opaque state', async t => {
  const {calls,baseUrl} = await provider(t);
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const chat = store.chats.create({title:'Mine'},null).id;
  const other = store.chats.create({title:'Other'},null).id;
  const run = (id=chat, owner=null) => imageRun({...cfg,baseUrl},entry,store,id,owner,true,()=>true);
  store.messages.add(chat,{role:'user',content:'blue',images:[{mime:raster.mime,data:png,referenceOnly:true}]});
  const message = store.messages.list(chat)[0];
  assert.ok(!JSON.stringify(toWire(message)).includes(png));
  const images = run();
  const [handle] = handles(images);
  assert.ok(handle);
  assert.deepEqual(handles(run(other)),[]);
  assert.deepEqual(handles(run(chat,'someone')),[]);
  const args = {prompt:'blue',reference_images:[handle]};
  assert.throws(()=>run(other).prepare(EDIT_IMAGE,args));
  assert.throws(()=>images.prepare(GENERATE_IMAGE,args));
  assert.throws(()=>images.prepare(EDIT_IMAGE,{...args,reference_images:[]}));
  assert.throws(()=>images.prepare(EDIT_IMAGE,{...args,quality:'low'}));
  const changed = {...args};
  assert.equal(images.prepare(EDIT_IMAGE,changed).ask,true);
  changed.prompt='green';
  assert.match(await images.call(EDIT_IMAGE,changed),/^Error/);
  assert.equal(calls.length,0);
  images.prepare(EDIT_IMAGE,args);
  const result = await images.call(EDIT_IMAGE,args);
  assert.equal(parseOutputNotes(result).length,1,result);
  assert.ok(!result.includes('opaque'));
  assert.match(await images.call(EDIT_IMAGE,args),/^Error/);
  const next = {prompt:'red',reference_images:[result.match(/img_[a-f0-9]+/)[0]]};
  images.prepare(EDIT_IMAGE,next);
  await images.call(EDIT_IMAGE,next);
  assert.equal(calls[1].body.get('encrypted_edit_state'),'opaque');
  assert.equal(store.outputs.library(null,10,chat).length,2);
  assert.equal(store.usage.auxiliaryFor(chat)[0].cost,0.02);
  images.prepare(EDIT_IMAGE,args);
  store.messages.deleteForChat(chat);
  assert.match(await images.call(EDIT_IMAGE,args),/^Error/);
  assert.equal(calls.length,2);
});

test('implicit edits pin selected uploads in order, never guess between older images or override conflicting handles', async t => {
  const {calls,baseUrl} = await provider(t);
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const chat = store.chats.create({title:'Mine'},null).id;
  const run = () => imageRun({...cfg,baseUrl},entry,store,chat,null,true,()=>true);
  const upload = {mime:raster.mime,data:png};
  const add = images => store.messages.add(chat,{role:'user',content:'edit',images});
  const args = {prompt:'combine'};
  assert.throws(()=>run().prepare(EDIT_IMAGE,args));
  add([upload]);
  const [old] = handles(run());
  store.messages.add(chat,{role:'user',content:'change it'});
  assert.equal(run().prepare(EDIT_IMAGE,args).preview.sources.length,1);
  add([upload]);
  const current = run();
  const [latest] = handles(current);
  assert.notEqual(latest,old);
  assert.deepEqual(current.prepare(EDIT_IMAGE,args).preview.sources,
    current.prepare(EDIT_IMAGE,{...args,reference_images:[latest]}).preview.sources);
  add([upload,upload]);
  assert.throws(()=>run().prepare(EDIT_IMAGE,args));
  const selected = {...upload,referenceOnly:true};
  add([selected,upload,selected]);
  const images = run();
  const ids = handles(images);
  assert.throws(()=>images.prepare(GENERATE_IMAGE,args));
  for (const reference_images of [[old],ids.slice().reverse(),[],null,['bogus']])
    assert.throws(()=>images.prepare(EDIT_IMAGE,{...args,reference_images}));
  const {preview} = images.prepare(EDIT_IMAGE,args);
  assert.deepEqual(preview.sources.map(url=>url.split('/').at(-1)),['0','2']);
  assert.match(await images.call(EDIT_IMAGE,args),/Edit handle/);
  assert.equal(calls[0].body.getAll('image[]').length,2);
  store.messages.add(chat,{role:'user',content:'what about earlier?'});
  const later = run();
  assert.deepEqual(later.describe(editImageToolDef()),images.describe(editImageToolDef()));
  assert.match(later.sourceNote,/Supply reference_images/);
  assert.throws(()=>later.prepare(EDIT_IMAGE,args));
  assert.equal(later.prepare(EDIT_IMAGE,{...args,reference_images:[old]}).preview.sources.length,1);
});

test('text-only chat can omit handles. Denied edits make no provider request', async t => {
  const {calls,baseUrl} = await provider(t);
  const dir = mkdtempSync(join(tmpdir(),'image-editor-'));
  const { start } = await import('../server/server.ts');
  const app = await start({port:0,host:'127.0.0.1',configFile:false,dbPath:join(dir,'chat.db'),mcpServers:{},
    config:{authMode:'local',baseUrl,model:'writer',models:[{id:'writer',model:'writer',images:false}],imageGeneration,autoTitle:false,retrieval:{mode:'lexical'}}});
  t.after(async()=>{ await app.shutdown(); rmSync(dir,{recursive:true,force:true}); });
  const post = (path,body) => fetch('http://127.0.0.1:'+app.address().port+'/api/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
  for (const decision of ['deny','allow']) {
    const res = await post('chat',{chatId:decision,message:'Blue',images:[{mime:'image/png',dataBase64:png,referenceOnly:true}]});
    assert.equal(res.status,200);
    let stream = '', asked = false;
    for await (const chunk of res.body) {
      stream += Buffer.from(chunk).toString();
      if (!asked && stream.includes('"type":"approval"')) {
        asked = true;
        assert.ok(stream.includes('"allowAlways":false'));
        assert.equal((await post('chats/'+decision+'/approve',{id:'edit',decision})).status,200);
      }
    }
    assert.ok(asked,stream.slice(-400));
    const get = async path => (await fetch('http://127.0.0.1:'+app.address().port+'/api/'+path)).json();
    const tool = (await get('chats/'+decision)).messages.find(m => m.role === 'tool');
    const { report, days } = await get('usage?report=1&conversation='+decision+'&request=edit_image');
    if (decision === 'allow') {
      assert.match(stream, /"imageRequest":"edit_image"/);
      assert.equal(tool.usage.input_tokens,42);
      assert.equal(tool.usage.output_tokens,700);
      assert.equal(tool.usage.image_input_tokens,35);
      assert.ok(!JSON.stringify(tool.usage).includes('opaque'));
      assert.deepEqual([report.images.requests,report.total.input,report.total.output,report.total.imageOutput], [1,42,700,690]);
      assert.equal(report.breakdown[0].activity,'chat');
      assert.deepEqual([days[0].in,days[0].out],[42,700]);
      const all = await get('usage?report=1&conversation='+decision);
      assert.deepEqual([all.days[0].in,all.days[0].out],[42,700], 'replay receipts are not extra requests');
      assert.doesNotMatch(JSON.stringify(calls.filter(c=>c.chat)), /imageRequest/);
    } else {
      assert.equal(report.total.requests,0);
      assert.equal(tool.usage,undefined);
    }
    assert.equal(calls.filter(c=>c.url).length,decision==='deny'?0:1);
    assert.ok(!JSON.stringify(calls.filter(c=>c.chat)).includes(png));
    const previous = calls.at(-1).chat;
    assert.match(previous.messages.at(-1).content,/img_[a-f0-9]+/);
    assert.doesNotMatch(JSON.stringify(previous.tools),/img_[a-f0-9]{12}/);
    const followup = await post('chat',{chatId:decision,message:'What changed?'});
    await followup.text();
    const next = calls.at(-1).chat;
    assert.match(next.messages.at(-1).content,/earlier upload/);
    assert.equal(JSON.stringify(next.tools),JSON.stringify(previous.tools));
    const history = previous.messages.slice(0,-1);
    assert.equal(JSON.stringify(next.messages.slice(0,history.length)),JSON.stringify(history));
  }
});

test('a vision model is shown results only when asked to, and never one made from an Editing only upload', async t => {
  const {baseUrl} = await provider(t);
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const upload = {mime:raster.mime,data:png};
  const make = async (chat, name, { showResults = true, vision = true, args = {prompt:'blue'}, run } = {}) => {
    const images = run ?? imageRun({...cfg,baseUrl,imageGeneration:{...imageGeneration,showResults}},entry,store,chat,null,true,()=>true,new Map(),vision);
    const seen = [];
    images.prepare(name,args);
    const result = await images.call(name,args,undefined,i=>seen.push(i));
    assert.match(result, seen.length ? /shown to you during this turn only/ : /receipt only/);
    return { images, seen, handle: result.match(/Edit handle: (img_[a-f0-9]+)/)[1] };
  };
  const open = store.chats.create({title:'Open'},null).id;
  store.messages.add(open,{role:'user',content:'blue',images:[upload]});
  assert.equal((await make(open,EDIT_IMAGE,{showResults:undefined,args:{prompt:'x'},vision:false})).seen.length,0);
  assert.equal((await make(open,GENERATE_IMAGE,{showResults:false})).seen.length,0);
  assert.deepEqual((await make(open,GENERATE_IMAGE)).seen,[{mime:'image/png',data:png}]);
  const [own] = handles(imageRun({...cfg,baseUrl},entry,store,open,null,true,()=>true));
  assert.equal((await make(open,EDIT_IMAGE,{args:{prompt:'x',reference_images:[own]}})).seen.length,1);

  const kept = store.chats.create({title:'Kept'},null).id;
  store.messages.add(kept,{role:'user',content:'blue',images:[{...upload,referenceOnly:true}]});
  const first = await make(kept,EDIT_IMAGE);
  assert.equal(first.seen.length,0);
  const again = {prompt:'red',reference_images:[first.handle]};
  assert.equal((await make(kept,EDIT_IMAGE,{run:first.images,args:{...again}})).seen.length,0,'an edit of that edit, same turn');
  store.messages.add(kept,{role:'user',content:'and now red'});
  assert.equal((await make(kept,EDIT_IMAGE,{args:{...again}})).seen.length,0,'an edit of that edit, a later turn');
  assert.equal((await make(kept,GENERATE_IMAGE)).seen.length,1,'a picture made from words alone');
  assert.match(configProblems({...cfg,imageGeneration:{...imageGeneration,showResults:'yes'}}).join(),/showResults/);
});

test('a shown result reaches the next request of its turn, and no later one', async t => {
  const {calls,baseUrl} = await provider(t);
  const dir = mkdtempSync(join(tmpdir(),'image-shown-'));
  const { start } = await import('../server/server.ts');
  const app = await start({port:0,host:'127.0.0.1',configFile:false,dbPath:join(dir,'chat.db'),mcpServers:{},
    config:{authMode:'local',baseUrl,model:'writer',imageGeneration:{...imageGeneration,approval:'auto',showResults:true},autoTitle:false,retrieval:{mode:'lexical'}}});
  t.after(async()=>{ await app.shutdown(); rmSync(dir,{recursive:true,force:true}); });
  const say = async message => (await fetch('http://127.0.0.1:'+app.address().port+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({chatId:'fox',message}),signal:AbortSignal.timeout(8000)})).text();
  await say('Draw a fox');
  const asked = () => calls.filter(c=>c.chat).map(c=>JSON.stringify(c.chat).includes(png));
  assert.deepEqual(asked(),[false,true]);
  await say('Thanks');
  assert.deepEqual(asked(),[false,true,false]);
});

test('the tools say which one sees a picture, and never point at editing where it is not offered', async t => {
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const chat = store.chats.create({title:'Bunny'}).id;
  const words = canEdit => imageRun(cfg,entry,store,chat,null,canEdit,()=>true).describe(generateImageToolDef()).function.description;
  assert.match(words(true),/cannot see any picture.*use edit_image/);
  assert.match(words(false),/cannot see any picture/);
  assert.doesNotMatch(words(false),/edit_image/);
  assert.match(editImageToolDef().function.description,/like this/);
});

test('role grants separate making pictures from editing uploads and keep provider IDs private', async t => {
  const {trustedServer} = await import('./trusted-helpers.js');
  const {srv,as} = await trustedServer({imageGeneration,access:{roles:{
    painter:{features:['chat','tools','image-create'],models:'*'},
    editor:{features:['chat','tools','image-edit','images'],models:'*'},
    restricted:{features:['chat','tools','image-edit'],models:'*'}
  }}});
  t.after(()=>srv.shutdown());
  for (const [role,allowed] of [['painter',[GENERATE_IMAGE]],['editor',[EDIT_IMAGE]],['restricted',[]]]) {
    const get = as({id:role,role});
    const {data} = await get('/api/chat/tools');
    assert.deepEqual(data.builtins.map(tool=>tool.name).filter(n=>[EDIT_IMAGE,GENERATE_IMAGE].includes(n)),allowed);
    assert.ok(!('imageGeneration' in (await get('/api/config')).data));
    assert.ok(!JSON.stringify((await get('/api/assistants/editor/defaults')).data).includes('"paint"'));
  }
});

test('pinned providers, stale approval, bad dimensions and mixed sizing fail before dispatch', async t => {
  const {calls,baseUrl} = await provider(t);
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const chat = store.chats.create({title:'Mine'},null).id;
  let allowed = true;
  const images = imageRun({...cfg,baseUrl},entry,store,chat,null,true,()=>allowed);
  const request = {prompt:'paint'};
  images.prepare(GENERATE_IMAGE,request);
  allowed = false;
  assert.match(await images.call(GENERATE_IMAGE,request),/^Error/);
  const oversized = Buffer.from(raster.data);
  oversized.writeUInt32BE(50000,16);
  await assert.rejects(generateImage({...cfg,baseUrl},'x',{id:'missing'}),/not configured/);
  await assert.rejects(generateImage({...cfg,baseUrl},'x',{references:[{...raster,data:oversized}]}),/dimensions/);
  const model = {...entry,api:'references',aspectRatios:['3:2'],resolutions:['2K'],defaults:{size:'1024x1024'}};
  const settings = {...cfg,baseUrl,imageGeneration:{...imageGeneration,models:[model]}};
  await assert.rejects(generateImage(settings,'x',{size:'1024x1024',aspectRatio:'3:2'}),/pixel size/);
  assert.equal(calls.length,0);
  await generateImage(settings,'x',{aspectRatio:'3:2',resolution:'2K'});
  assert.equal(calls[0].body.size,undefined);
  assert.equal(calls[0].body.aspect_ratio,'3:2');
  assert.equal(calls[0].body.resolution,'2K');
});

test('image setup distinguishes internal IDs, display names and provider IDs before save', async () => {
  const { imageIssue, suggestedApi } = await import('../web/src/panels/settings/image_draft.ts');
  const draft = fromConfig(cfg);
  const model = draft.imageGeneration.models[0];
  model.label = 'Studio pictures';
  model.model = ' ';
  assert.equal(imageIssue(draft).field, 'imModel0');
  model.model = 'vendor/paint';
  assert.equal(imageIssue(draft), undefined);
  const saved = buildPatch(draft, { admin: true, lockedKeys: new Set() }).imageGeneration.models[0];
  assert.deepEqual([saved.id, saved.label, saved.model], ['art', 'Studio pictures', 'vendor/paint']);
  model.id = 'vendor/paint';
  assert.equal(imageIssue(draft).field, 'imId0');
  model.id = 'art';
  model.sizes = ['wide'];
  assert.equal(imageIssue(draft).field, 'sizes0');
  assert.equal(suggestedApi('https://openrouter.ai/api/v1'), 'references');
  assert.equal(suggestedApi('https://example.org/v1'), 'images');
});

const listed = (id, inputs, outputs, endpoints, extra) => ({ id, name: id, endpoints, architecture: { input_modalities: inputs, output_modalities: outputs }, ...extra });
const IMAGES = ['/api/v1/images'];
const BOTH = ['/api/v1/chat/completions', ...IMAGES];
const refs = (id, min, max) => ({ id, supported_parameters: { input_references: { type: 'range', min, max } } });

test('a provider model brings the request format and tools its provider lists, and nothing it does not', () => {
  const rows = [
    listed('muse', ['text','image'], ['image'], IMAGES),
    listed('omni', ['text','image'], ['image','text'], BOTH),
    listed('editor', ['text','image'], ['image'], IMAGES),
    listed('writer-only', ['text'], ['image'], IMAGES),
    listed('unmeasured', ['text','image'], ['image'], IMAGES),
    listed('muse:batch', ['text','image'], ['image'], ['/api/v1/batches']),
    listed('words', ['text'], ['text'], BOTH),
    { id: 'plain', output_modalities: ['image'] }, null, 'junk'
  ];
  const found = Object.fromEntries(providerModels(rows, true, [refs('muse',0,10), refs('omni',0,3), refs('editor',1,1)]).map(m => [m.id, m.image]));
  assert.deepEqual(found, {
    muse: { api: 'references', maxReferences: 8, generate: true },
    omni: { api: 'chat', maxReferences: 3, generate: true },
    editor: { api: 'references', maxReferences: 1, generate: false },
    'writer-only': { api: 'references', generate: true, maxReferences: 0 },
    unmeasured: { api: 'references', generate: true, maxReferences: 1 },
    plain: undefined
  });
  for (const [id, image] of Object.entries(found)) if (image)
    assert.deepEqual(configProblems({ ...cfg, imageGeneration: { models: [{ id, model: id, ...image }] } }), []);
  assert.ok(providerModels(rows, false).every(m => !m.image));
});

test('finding image models on OpenRouter reads its image lists, and survives losing the limits', async t => {
  const route = settingsRoutes({ config: () => cfg }).find(r => r.path.test('/api/connectors/test'));
  const asked = [];
  let limits = 200;
  t.mock.method(globalThis, 'fetch', async url => {
    asked.push(String(url));
    return String(url).endsWith('/images/models') ? Response.json({ data: [refs('muse',0,10)] }, { status: limits })
      : Response.json({ data: [listed('muse', ['text','image'], ['image'], IMAGES)] });
  });
  const find = async (baseUrl, listModels) => {
    const req = Readable.from([Buffer.from(JSON.stringify({ baseUrl, listModels }))]);
    req.headers = { 'content-type': 'application/json' };
    let body = '';
    const res = { writeHead() { return res; }, setHeader() {}, end(s) { body = String(s); } };
    await route.handle({ req, res, auth: { isAdmin: true } });
    return JSON.parse(body).providerModels[0].image;
  };
  const router = 'https://openrouter.ai/api/v1';
  assert.equal((await find(router, 'image')).maxReferences, 8);
  assert.deepEqual(asked.splice(0), [router + '/models?output_modalities=image', router + '/images/models']);
  limits = 500;
  assert.deepEqual(await find(router, 'image'), { api: 'references', generate: true, maxReferences: 1 });
  asked.length = 0;
  await find(router, 'chat');
  await find('https://example.org/v1', 'image');
  assert.deepEqual(asked, [router + '/models', 'https://example.org/v1/models']);
});

test('image billing retains only reported counts and never adds image detail twice', () => {
  const u = imageUsage({prompt_tokens:100,completion_tokens:200,prompt_tokens_details:{image_tokens:90,cached_tokens:50},
    completion_tokens_details:{image_tokens:190},total_cost:0.2,other:'private'});
  assert.deepEqual(JSON.parse(JSON.stringify(u)), {input_tokens:100,output_tokens:200,image_input_tokens:90,
    image_output_tokens:190,cached_tokens:50,cost:0.2});
  assert.equal(imageUsage({input_tokens_details:{image_tokens:10,text_tokens:3}}).input_tokens,13);
  assert.equal(imageUsage({output_tokens:-10}).output_tokens,undefined);
  assert.equal(imageUsage({cost:0}).input_tokens,undefined);
});
