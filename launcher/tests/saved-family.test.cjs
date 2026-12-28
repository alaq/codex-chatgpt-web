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
  const family = {proofVersion:1,scope:scopeFor(host,target),id:familyID('Family Two')};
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
  return {directory,target,state,grant,host,sender,request,confirm,child,data,parent,answer};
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

function immediate(f, change) {
  const s = f.sender(), read = s.readHistory;
  s.readHistory = async (...args) => {
    if (f.state.sent.length) {
      f.confirm();
      change(f);
    }
    return read(...args);
  };
  return s;
}

for (const [mode,change] of Object.entries({
  failed: f => f.data.mapping[f.child].message.status='failed',
  hidden: f => f.data.mapping[f.child].message.metadata={is_visually_hidden_from_conversation:true},
  stale: f => f.data.mapping[f.child].message.create_time-=3600,
  wrongBranch: f => f.data.current_node=f.parent,
  wrongNode: f => f.data.mapping[f.child].id=f.answer,
  wrongMessage: f => f.data.mapping[f.child].message.id=f.parent,
  otherChild: f => {
    const id=randomUUID();
    f.data.mapping[id]={id,parent:f.parent,message:{id,author:{role:'user'}}};
  },
  sameWordsOffBranch: f => {
    const id=randomUUID(), node=structuredClone(f.data.mapping[f.child]);
    node.id=node.message.id=id;
    node.parent=randomUUID();
    f.data.mapping[id]=node;
  },
  extraPart: f => f.data.mapping[f.child].message.content.parts.push({}),
  activeJournal: f => changeJournal(f,'active'),
  transactionJournal: f => changeJournal(f,f.request.transactionId),
  lateGrant: f => f.grant.authorized=false,
  lateOwner: f => f.grant.accountKey='e'.repeat(64),
})) {
  test('immediate and restarted checks withhold a receipt on '+mode,async t=>{
    const f=setup(t);
    await assert.rejects(immediate(f,change).send(f.request), /uncertain/);
    const snapshot=structuredClone(f.state);
    await assert.rejects(f.sender().send({...f.request,reconcileOnly:true}));
    assert.equal(snapshot.sent.length,1);
    assert.deepEqual(f.state,snapshot);
    const dir=path.join(f.directory,fs.readdirSync(f.directory)[0]);
    assert.equal(fs.existsSync(path.join(dir,'prior-proof.json')),false);
    for (const name of ['active',f.request.transactionId])
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir,name+'.json'))).status,'submitting');
  });
}

function changeJournal(f,name) {
  const file=path.join(f.directory,fs.readdirSync(f.directory)[0],name+'.json');
  const record=JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file,JSON.stringify({...record, parentId:randomUUID()}));
}

for (const mode of ['user','pending','in_progress','complete']) {
  test('verified user receipt survives restart, answer completion separately gates admission: '+mode,async t=>{
    const f=setup(t);
    const s=immediate(f,()=>{
      if (mode==='user') f.data.current_node=f.child;
      else if (mode!=='complete') Object.assign(f.data.mapping[f.answer].message,{status:mode,end_turn:false});
    });
    assert.equal((await s.send(f.request)).userMessageId,f.child);
    assert.equal((await f.sender().send({...f.request,reconcileOnly:true})).userMessageId,f.child);
    const next={...f.request,transactionId:'e'.repeat(64),family:{...f.request.family,id:familyID('Family One')}};
    if (mode!=='complete') await assert.rejects(f.sender().send(next),/uncertain_prior/);
    assert.deepEqual([f.state.opens,f.state.sent],[1,['Family Two']]);
    if (mode!=='user') {
      const alt=randomUUID();
      f.data.mapping[alt]={...f.data.mapping[f.answer],id:alt};
      f.data.current_node=alt;
      await assert.rejects(f.sender().send({...f.request,reconcileOnly:true}),/uncertain/);
      delete f.data.mapping[alt];
    }
    f.data.current_node=f.answer;
    Object.assign(f.data.mapping[f.answer].message,{status:'finished_successfully',end_turn:true});
    assert.equal((await f.sender().send({...f.request,reconcileOnly:true})).userMessageId,f.child);
    assert.equal(f.state.opens,1);
    // An explicit second click is permitted only now. No new child
    // exists for it, so the original ID cannot acknowledge that click.
    await assert.rejects(f.sender().send(next),/uncertain/);
    assert.deepEqual(f.state.sent,['Family Two','Family One']);
  });
}

test('unknown history version cannot settle after click or restart',async t=>{
  const f=setup(t);
  for (const reconcileOnly of [false,true]) {
    const s=immediate(f,()=>{}), read=s.readHistory;
    s.readHistory=async(...args)=>{
      const value=await read(...args);
      return f.state.sent.length ? {...value,version:2} : value;
    };
    await assert.rejects(s.send({...f.request,reconcileOnly}),/uncertain|identity_changed/);
    assert.equal(f.state.sent.length,1);
  }
});

for (const drift of ['none','attachment','unfinished','edited']) {
  test('deliberate repeated words after streaming need a new ID and the pinned original: '+drift,async t=>{
    const f=setup(t);
    const s=immediate(f,()=>{ f.data.current_node=f.child; });
    assert.equal((await s.send(f.request)).userMessageId,f.child);
    // The answer finished while the launcher was closed. No intervening
    // receipt check promotes the stored user-only proof.
    f.data.current_node=f.answer;
    const next={...f.request,transactionId:'e'.repeat(64),family:{...f.request.family,id:familyID('Family One')}};
    const id=randomUUID(), restarted=f.sender(), read=restarted.readHistory;
    restarted.readHistory=async(...args)=>{
      if (f.state.sent.length===2) {
        const original=f.data.mapping[f.child].message;
        f.data.mapping[id]={id,parent:f.answer,message:{...original,id,create_time:Date.now()/1000}};
        f.data.current_node=id;
        if (drift==='edited') original.content={content_type:'text',parts:['changed']};
        if (drift==='attachment') original.metadata={attachments:[{name:'other'}]};
        if (drift==='unfinished') f.data.mapping[f.answer].message.end_turn=false;
      }
      return read(...args);
    };
    if (drift==='none') {
      assert.equal((await restarted.send(next)).userMessageId,id);
      assert.equal((await f.sender().send({...f.request,reconcileOnly:true})).userMessageId,f.child);
      assert.equal((await f.sender().send({...next,reconcileOnly:true})).userMessageId,id);
    } else {
      await assert.rejects(restarted.send(next),/uncertain/);
      await assert.rejects(f.sender().send({...next,reconcileOnly:true}),/uncertain/);
    }
    assert.deepEqual(f.state.sent,['Family Two','Family One']);
  });
}
