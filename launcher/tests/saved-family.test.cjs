const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {familyID, scopeFor} = require('../electron/saved-family.cjs');
const {SavedSender, savedFamilies, validateRequest, openSavedConversation} = require('../electron/saved-send.cjs');
const {fixture} = require('./fixtures/family-window.cjs');

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'saved-family-'));
  const target = {accountKey:'a'.repeat(64), conversationId:randomUUID()};
  const parent = randomUUID(), child = randomUUID(), answer = randomUUID();
  const data = {conversation_id:target.conversationId,current_node:parent,
    mapping:{[parent]:{id:parent,message:{author:{role:'assistant'},status:'finished_successfully'}}}};
  const host = {profile:'development', browserInteractionMode:()=>'automatic',view:{webContents:{session:{}}}};
  const grant = {...target, authorized:true, workspaceKey:'b'.repeat(64), grantKey:'c'.repeat(64), dedicatedSaved:true};
  host.savedFamilyBinding = (_,document)=>({...grant, document});
  const electron = require.resolve('electron');
  const previous = require.cache[electron], enabled = process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED;
  process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED='1';
  t.after(()=>{
    if (enabled === undefined) delete process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED;
    else process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED=enabled;
    if (previous) require.cache[electron]=previous;
    else delete require.cache[electron];
    fs.rmSync(directory,{recursive:true,force:true});
  });
  const {state, FakeWindow} = fixture(target.conversationId,()=>{});
  require.cache[electron] = {exports:{BrowserWindow:FakeWindow},loaded:true};
  const family = {scope:scopeFor(host,target),id:familyID('Family Two')};
  const request = {version:1,...target,family,text:'Exact words',transactionId:'d'.repeat(64)};
  const sender = () => new SavedSender({directory, attempts:1,
    familyScope:(r,document)=>scopeFor(host,r,document),
    verifyAccount:async()=>grant.accountKey,
    readHistory:async()=>{
      if (state.picks.length && state.revoke) grant.authorized=false;
      return {version:1,accountKey:target.accountKey,raw:JSON.stringify(data)};
    },
    openConversation:(id,text)=>openSavedConversation(host,id,text)});
  const confirm = ()=>{
    data.mapping[child]={id:child,parent,message:{id:child,create_time:Date.now()/1000,
      author:{role:'user'},status:'finished_successfully',content:{content_type:'text',parts:[request.text]}}};
    data.mapping[answer]={id:answer,parent:child,message:{author:{role:'assistant'},status:'finished_successfully',end_turn:true}};
    data.current_node=answer;
  };
  return {directory,target,state,grant,host,sender,request,confirm,child};
}

test('old launcher or changed workspace grant cannot infer a binding or open the picker',async t=>{
  const f=setup(t);
  for (const change of [{grantKey:null},{workspaceKey:null},{accountKey:'e'.repeat(64)},
    {conversationId:randomUUID()},{authorized:false}]) {
    const original = {...f.grant};
    Object.assign(f.grant,change);
    assert.throws(()=>scopeFor(f.host,f.target));
    Object.assign(f.grant,original);
  }
  delete f.host.savedFamilyBinding;
  assert.throws(()=>scopeFor(f.host,f.target));
  await assert.rejects(savedFamilies(f.host,f.target));
  assert.equal((await f.sender().send(f.request)).status,'not_sent');
  assert.equal(f.state.opens,0);
  for (const family of [null,{}, {...f.request.family,effort:'low'}, {id:'Family Two',scope:'a'.repeat(64)}])
    assert.throws(()=>validateRequest({...f.request,family}));
});

for (const mode of ['disabled','reset','revoke','workspace','grant','document']) {
  test('no submission on '+mode,async t=>{
    const f=setup(t);
    if (mode==='workspace') f.grant.workspaceKey='e'.repeat(64);
    else if (mode==='grant') f.grant.grantKey='f'.repeat(64);
    else if (mode==='document') f.grant.dedicatedSaved=false;
    else f.state[mode]=true;
    assert.equal((await f.sender().send(f.request)).status,'not_sent');
    assert.deepEqual(f.state.sent,[]);
    assert.equal(f.state.picks.length,['reset','revoke'].includes(mode)?1:0);
    const check = f.sender().send({...f.request,reconcileOnly:true});
    if (['revoke','workspace','grant'].includes(mode)) await assert.rejects(check,/unavailable/);
    else assert.equal((await check).status,'not_sent');
    assert.deepEqual(f.state.sent,[]);
  });
}

test('a final radio drift after journaling cannot turn matching words into a receipt',async t=>{
  const f=setup(t);
  f.state.lastChange=true;
  await assert.rejects(f.sender().send(f.request),/uncertain/);
  f.confirm();
  await assert.rejects(f.sender().send({...f.request,reconcileOnly:true}),/uncertain/);
  assert.deepEqual(f.state.sent,[]);
  assert.equal(f.state.opens,1);
});

test('restart preserves original model identity, no picker on check or duplicate',async t=>{
  const {state,grant,sender,request,confirm,child}=setup(t);
  await assert.rejects(sender().send(request),/uncertain/);
  confirm();
  for (const family of [undefined,{...request.family,id:familyID('Family One')}]) {
    for (const reconcileOnly of [false,true])
      await assert.rejects(sender().send({...request,reconcileOnly,family}),/conflict/);
  }
  grant.workspaceKey='e'.repeat(64);
  await assert.rejects(sender().send({...request,reconcileOnly:true}),/unavailable/);
  grant.workspaceKey='b'.repeat(64);
  assert.equal((await sender().send({...request,reconcileOnly:true})).userMessageId,child);
  assert.equal((await sender().send(request)).userMessageId,child);
  assert.deepEqual([state.opens,state.menus,state.picks,state.sent],[1,2,['Family Two'],['Family Two']]);
});
