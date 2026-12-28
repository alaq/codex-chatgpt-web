const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {randomUUID} = require('node:crypto');
const {fixture, hash} = require('./fixtures/separate.cjs');
const {SavedSender, writeRecord, validateRequest, savedSendStatus} = require('../electron/saved-send.cjs');

function unchanged(f) {
  assert.deepEqual(f.read('active'), f.click);
  assert.deepEqual(f.read(f.a.transactionId), f.click);
  assert.equal(f.read(f.b.transactionId), null);
  assert.equal(f.clicks, 0);
}
test('review adds only the immutable click digest, no text, override or production capability', async t => {
  const f = fixture(t);
  const before = fs.readdirSync(f.journal);
  const originals = before.map(name => fs.readFileSync(f.file(name.slice(0,-5))));
  const observed = await f.review();
  const name = 'decision-' + f.scope.prior;
  assert.deepEqual(fs.readdirSync(f.journal).sort(), [...before, name + '.json'].sort());
  assert.deepEqual(f.read(name), {kind:'reviewed', click:evidence(f.click)});
  const inode = fs.statSync(f.file(name)).ino;
  assert.deepEqual(await f.review(), observed);
  assert.equal(fs.statSync(f.file(name)).ino, inode);
  assert.deepEqual(before.map(name => fs.readFileSync(f.file(name.slice(0,-5)))), originals);
  assert.equal(f.prepares, 0);
  unchanged(f);
  const s = observed.snapshot;
  assert.equal(s.guard, 3);
  assert.equal(s.active.text_digest, hash(f.a.text));
  assert.deepEqual(s.active, s.receipt);
  assert.equal(s.candidate_hash, hash(f.b.text));
  assert.ok(!JSON.stringify(observed).includes('Original'));
  for (const change of [{reviewed:true}, {claim:f.claim}, {action:'separate'}, {priorTransactionId:f.scope.prior}])
    assert.throws(() => validateRequest({...f.b, ...change}), /invalid_request/);
  assert.throws(() => savedSendStatus({profile:'development'}, {action:'review'}));
  await assert.rejects(new SavedSender({...f.opts,reviewHost:null}).sendSeparate(f.b));
  for (const change of [{attachments:[]}, {reconcileOnly:false}, {family:null}, {text:f.a.text}])
    await assert.rejects(f.sender().sendSeparate({...f.b,...change}));
  await assert.rejects(f.sender().send(f.b), /uncertain_prior/);
  unchanged(f);
});

for (const [name,change] of Object.entries({
  original:f => { f.b.text = f.a.text; },
  whitespace:f => { f.b.text = '  Original\u00a0fixture  '; },
  missingOriginal:f => { delete f.scope.originalText; },
  unrelatedOriginal:f => { f.scope.originalText = 'other'; },
  missingReceipt:f => fs.unlinkSync(f.file(f.a.transactionId)),
  conflict:f => writeRecord(f.file('active'), {...f.click, error:null}),
  alreadyAccepted:f => writeRecord(f.file(f.a.transactionId), {...f.click, userMessageId:randomUUID()}),
  orphan:f => writeRecord(f.file(hash('other')), {...f.click, transactionId:hash('other')}),
  earlierProof:f => writeRecord(f.file('prior-proof'), {version:1}),
  offBranch:f => { f.node('user', 'Original fixture', f.parent); f.graph.current_node = f.head; },
  hiddenCandidate:f => { f.node('user', f.b.text, f.parent); f.graph.current_node = f.head; },
  truncated:f => { f.graph.has_more = true; },
  missingChild:f => { f.graph.mapping[f.parent].children.push(randomUUID()); },
  mismatchedId:f => { f.graph.id = randomUUID(); },
  wrongAccount:f => { f.account = hash('other'); },
  earlyAnswer:f => { f.graph.mapping[f.head].message.create_time = 1; },
  stillRunning:f => { f.graph.mapping[f.head].message.end_turn = false; },
  existingDraft:f => { f.ready = false; },
  unsupportedContent:f => { f.graph.mapping[f.graph.mapping[f.head].parent].message.content.parts.push({}); }
})) test('observation rejects ' + name, async t => {
  const f = fixture(t);
  change(f);
  f.scope.source_revision = hash(f.source());
  f.scope.candidate_hash = hash(f.b.text);
  await assert.rejects(f.review(), /uncertain/);
  assert.equal(f.prepares + f.clicks, 0);
});

for (const [name,change] of Object.entries({
  replay:f => { f.claim.operation = 'status_only'; },
  expired:f => { f.claim.expires = Date.now(); },
  extended:f => { f.claim.expires = Date.now()+180000; },
  changedKey:f => { f.b.transactionId = hash('changed'); },
  reusedKey:f => { f.claim.transaction = f.b.transactionId = f.a.transactionId; },
  changedBody:f => { f.b.text += ' '; },
  anotherOwner:f => { f.scope.owner = hash('another'); },
  revision:f => { f.scope.draft_revision = hash('new revision'); },
  changedClaim:f => { f.onPrepare = () => { f.claim.token = randomUUID(); }; },
  replacedSession:f => { f.onPrepare = () => { f.same = false; }; },
  paused:f => { f.onPrepare = () => { f.opts.reviewHost.scope = () => null; }; },
  lateA:f => { f.onRead = n => { if (n === 3) { f.node('user', f.a.text, f.parent); f.graph.current_node = f.head; } }; },
  newBranch:f => { f.onRead = n => { if (n === 3) f.node('assistant','changed',f.head); }; },
  rotatedAccount:f => { f.onRead = n => { if (n === 3) f.account = hash('rotated'); }; },
  rotatedSession:f => { f.onRead = n => { if (n === 3) f.scope.session = hash('rotated'); }; },
  sameHeadChangedOtherBranch:f => { f.onRead = n => { if (n === 3) f.graph.mapping[f.parent].message.content.parts = ['changed']; }; },
  replacedJournal:f => { f.onRead = n => { if (n === 3) writeRecord(f.file(f.a.transactionId), {...f.click, error:true}); }; }
})) test('preparation and final source checks reject ' + name, async t => {
  const f = fixture(t);
  await f.review();
  change(f);
  await assert.rejects(f.send(), /uncertain/);
  assert.deepEqual(f.read('active'), f.click);
  assert.equal(f.clicks, 0);
  if (f.onRead) assert.equal(f.reads, 3);
});

test('lost reply, restart, exact independent recovery, no one can replay or borrow a receipt', async t => {
  const f = fixture(t);
  await f.review();
  const result = await f.send();
  assert.equal(result.status, 'uncertain');
  assert.equal(f.read('active').transactionId, f.b.transactionId);
  const before = f.opens;
  await assert.rejects(f.send());
  await assert.rejects(f.lookup(f.a), /uncertain/);
  await assert.rejects(f.lookup(f.b), /uncertain/);
  await assert.rejects(f.sender().send({...f.b,transactionId:hash('third')}), /uncertain_prior/);
  assert.equal(f.opens, before);
  const bId = f.node('user',f.b.text,f.head);
  f.node('assistant','B answer',bId);
  assert.equal((await f.lookup(f.b)).userMessageId, bId);
  await assert.rejects(f.lookup(f.a), /uncertain/);
  await assert.rejects(f.lookup({...f.a, text:f.b.text}), /uncertain/);
  const proof = f.read('prior-proof'), active = f.read('active');
  // The source subsequently exposes the original A branch with its own ID.
  const branch = f.graph.mapping[f.head].parent;
  delete f.graph.mapping[branch];
  f.graph.mapping[f.parent].children = [];
  const aId = f.node('user',f.a.text,f.parent);
  f.node('assistant','A answer',aId);
  assert.notEqual(aId,bId);
  assert.equal((await f.lookup(f.a)).userMessageId,aId);
  assert.deepEqual(f.read('active'),active);
  assert.deepEqual(f.read('prior-proof'),proof);
  assert.deepEqual(f.read(f.a.transactionId), f.click);
  assert.equal(f.opens, before);
  assert.equal(f.clicks,1);
});

test('two independent writers racing the final observation can click only once', async t => {
  const f = fixture(t);
  await f.review();
  const r = {...f.b, transactionId:hash('other')};
  const claim = {...f.claim, transaction:r.transactionId, token:randomUUID()};
  const other = new SavedSender({...f.opts,reviewHost:{...f.opts.reviewHost,claim:() => claim}});
  const results = await Promise.allSettled([f.send(),other.sendSeparate(r)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length,1);
  assert.equal(f.clicks,1);
  assert.deepEqual(f.read(f.a.transactionId), f.click);
});

test('a positive guard-2 receipt during preparation wins and preserves A', async t => {
  const f = fixture(t);
  await f.review();
  const {rememberProof} = require('../electron/prior-receipt.cjs');
  f.onPrepare = () => rememberProof(f.dir,{version:1, accountKey:f.a.accountKey, conversationId:f.a.conversationId,
    priorTransactionId:f.scope.prior, revision:f.scope.revision, priorMessageId:randomUUID(), branch:hash('branch')},
    require('../electron/saved-send.cjs').readRecord, writeRecord);
  await assert.rejects(f.send());
  unchanged(f);
});

for (const stage of ['claim','journal','active','lost-click','returned','active-returned']) {
  test('restart after interruption at ' + stage + ' never resubmits', async t => {
    const f = fixture(t);
    await f.review();
    const stop = () => { throw new Error('synthetic interruption'); };
    const write = fs.writeFileSync, rename = fs.renameSync;
    let writes = 0, renames = 0;
    fs.writeFileSync = (...args) => {
      write(...args);
      if (++writes === ({claim:1,journal:2})[stage]) stop();
    };
    fs.renameSync = (...args) => {
      rename(...args);
      if (++renames === ({active:1,returned:2,'active-returned':3})[stage]) stop();
    };
    if (stage === 'lost-click') f.onClick = stop;
    try { await assert.rejects(f.send(), /uncertain/); }
    finally { fs.writeFileSync = write; fs.renameSync = rename; }
    const clicks = f.clicks;
    assert.equal(clicks, ['claim','journal','active'].includes(stage) ? 0 : 1);
    await assert.rejects(f.send());
    await assert.rejects(f.lookup(f.b), /uncertain/);
    await assert.rejects(f.sender().send(f.b), /uncertain/);
    await assert.rejects(f.sender().send({...f.b,transactionId:hash('fresh')}), /uncertain/);
    assert.equal(f.clicks, clicks);
    assert.deepEqual(f.read(f.a.transactionId), f.click);
  });
}

test('the real renderer check refuses late text, upload, session and form drift before clicking', async t => {
  const {openSavedConversation} = require('../electron/saved-send.cjs');
  const vm = require('node:vm');
  const f = fixture(t);
  const session = {}, host = {view:{webContents:{session}}};
  const location = {};
  let clicks = 0, files = [], buttons, stop = false;
  const form = {querySelector:() => null, querySelectorAll:() => [{files}]};
  const editor = {tagName:'TEXTAREA', value:'', closest:() => form,
    style:{getPropertyValue:() => '', getPropertyPriority:() => '', setProperty(){}, removeProperty(){}},
    querySelectorAll:() => [], setSelectionRange(){}, focus(){ document.activeElement = editor; }};
  const button = {closest:s => s === 'form' ? form : null, getClientRects:() => [1], click(){ clicks++; }};
  buttons = [button];
  const document = {
    querySelector:s => s === '#prompt-textarea' ? editor : s.includes('stop-button') && stop ? {} : null,
    querySelectorAll:s => s === '#prompt-textarea' ? [editor] : buttons,
    execCommand:(name, show, value) => { assert.equal(name,'insertText'); editor.value = value; return true; }
  };
  class BrowserWindow {
    constructor() {
      this.webContents = {session, setWindowOpenHandler(){}, on(){},
        loadURL:async url => {location.href=url;}, getURL:() => location.href,
        executeJavaScript:async script => vm.runInNewContext(script, {document,location})};
    }
    isDestroyed(){return false;}
    destroy(){}
  }
  const name = require.resolve('electron'), saved = require.cache[name];
  require.cache[name] = {loaded:true, exports:{BrowserWindow}};
  t.after(() => { if (saved) require.cache[name] = saved; else delete require.cache[name]; });
  const ui = await openSavedConversation(host, f.b.conversationId, f.b.text);
  assert.equal(await ui.verifySeparate(false,f.b.text),true);
  editor.value = '   ';
  await assert.rejects(ui.prepareSeparate(f.b.text));
  assert.equal(editor.value,'   ');
  editor.value = '';
  await ui.prepareSeparate(f.b.text);
  assert.equal(editor.value, f.b.text);
  editor.value += ' ';
  await assert.rejects(ui.submitSeparate(f.b.text));
  editor.value = f.b.text;
  files = [{}];
  await assert.rejects(ui.submitSeparate(f.b.text));
  files = [];
  buttons = [button,button];
  await assert.rejects(ui.submitSeparate(f.b.text));
  buttons = [button];
  stop = true;
  await assert.rejects(ui.submitSeparate(f.b.text));
  stop = false;
  host.view.webContents.session = {};
  assert.equal(ui.sameSession(),false);
  host.view.webContents.session = session;
  assert.equal(clicks,0);
  assert.deepEqual(await ui.submitSeparate(f.b.text),{outcome:'click_returned'});
  assert.equal(clicks,1);
  await ui.close();
});

test('verified B admits an ordinary later transaction without modifying A', async t => {
  const f = fixture(t);
  await f.review();
  await f.send();
  const user = f.node('user',f.b.text,f.head);
  f.node('assistant','Answer to B',user);
  assert.equal((await f.lookup(f.b)).userMessageId,user);
  const c = {...f.b, text:'Third new message', transactionId:hash('third')};
  let clicked = 0;
  const sender = new SavedSender({...f.opts, openConversation:async () => ({
    sameSession:() => true, close:async () => {}, prepare:async () => {},
    submit:async text => {clicked++; f.node('user',text,f.graph.current_node); return {outcome:'click_returned'};}
  })});
  assert.equal((await sender.send(c)).status,'accepted');
  assert.equal(clicked,1);
  assert.deepEqual(f.read(f.a.transactionId),f.click);
  assert.equal((await f.lookup(f.b)).userMessageId,user);
  await assert.rejects(f.lookup(f.a));
  assert.equal(f.read('active').transactionId,c.transactionId);
});

test('a lingering original submitter cannot loosely settle A over the new active pointer', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.file('active'));
  fs.unlinkSync(f.file(f.a.transactionId));
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  let reads = 0;
  const slow = new SavedSender({...f.opts, readHistory:async () => {
    if (++reads === 3) {
      waiting.resolve();
      await release.promise;
    }
    return {version:1, accountKey:f.account, raw:f.source()};
  }, openConversation:async () => ({prepare:async () => {}, close:async () => {},
    sameSession:() => true, submit:async () => ({outcome:'click_returned'})})});
  f.graph.current_node = f.parent;
  const pending = slow.send(f.a);
  await waiting.promise;
  const original = f.read('active');
  f.scope.revision = hash(JSON.stringify(original));
  f.graph.current_node = f.head;
  f.graph.mapping[f.head].message.create_time = (Date.now()+1)/1000;
  f.scope.source_revision = hash(f.source());
  try { await f.review(); await f.send(); }
  finally {
    f.node('user',f.a.text,f.parent);
    release.resolve();
  }
  await assert.rejects(pending,/uncertain/);
  assert.deepEqual(f.read(f.a.transactionId), original);
  assert.equal(f.read('active').transactionId, f.b.transactionId);
  assert.equal(f.clicks,1);
});

test('a duplicate journal key cannot conceal a conflicting original receipt', async t => {
  const f = fixture(t);
  for (const key of ['active',f.a.transactionId]) {
    fs.writeFileSync(f.file(key), JSON.stringify(f.click).replace('{','{"status":"accepted",'));
  }
  await assert.rejects(f.review(),/uncertain/);
  assert.equal(f.clicks,0);
});

test('a direct ID fenced before interruption can only recover through exact fresh proof', async t => {
  const f = fixture(t);
  const id = randomUUID();
  writeRecord(f.file('decision-' + f.a.transactionId), {
    kind:'verified', revision:f.scope.revision, userMessageId:id
  });
  await assert.rejects(f.review(),/uncertain/);
  delete f.graph.mapping[f.graph.mapping[f.head].parent];
  delete f.graph.mapping[f.head];
  f.graph.mapping[f.parent].children = [];
  const changed = f.node('user', f.a.text, f.parent);
  const response = f.node('assistant', 'answer', changed);
  await assert.rejects(f.lookup(f.a),/uncertain/);
  delete f.graph.mapping[response];
  delete f.graph.mapping[changed];
  f.graph.mapping[f.parent].children = [];
  f.node('user',f.a.text,f.parent,id);
  f.node('assistant','answer',id);
  assert.equal((await f.lookup(f.a)).userMessageId,id);
  assert.equal(f.clicks,0);
});

test('a separate claim excludes another decision even when an older writer resumes', async t => {
  const f = fixture(t);
  await f.review();
  await f.send();
  const {reserve,decisionPath} = require('../electron/saved-decision.cjs');
  const {readRecord} = require('../electron/saved-send.cjs');
  assert.throws(() => reserve(decisionPath(f.journal,f.scope.prior),{
    kind:'verified',revision:f.scope.revision,userMessageId:randomUUID()
  },readRecord),/uncertain/);
  assert.deepEqual(f.read(f.a.transactionId),f.click);
  assert.equal(f.read('active').transactionId,f.b.transactionId);
});

test('even a changed graph cannot assign B’s native ID to a late A', async t => {
  const f = fixture(t);
  await f.review();
  await f.send();
  const id = f.node('user',f.b.text,f.head);
  f.node('assistant','B response',id);
  assert.equal((await f.lookup(f.b)).userMessageId,id);
  for (const key of Object.keys(f.graph.mapping)) if (key !== f.parent) delete f.graph.mapping[key];
  f.graph.mapping[f.parent].children = [];
  f.node('user',f.a.text,f.parent,id);
  f.node('assistant','late answer',id);
  await assert.rejects(f.lookup(f.a),/uncertain/);
  assert.equal(f.read('late-' + f.scope.prior),null);
  assert.equal(f.clicks,1);
});

function evidence(a) {
  return {version:1, accountKey:a.accountKey, conversationId:a.conversationId, transactionId:a.transactionId,
    textHash:a.textHash, revision:hash(JSON.stringify(a)), pairDigest:hash(JSON.stringify([a,a]))};
}

function genuineOriginal(f) {
  const root = f.graph.mapping[f.parent];
  root.children = [];
  f.graph.mapping = {[f.parent]:root};
  const user = f.node('user',f.a.text,f.parent);
  f.node('assistant','Original answer',user);
  return user;
}

function verifyOriginal(f) {
  const {checkPrior} = require('../electron/prior-receipt.cjs');
  const {readRecord, acknowledgedMessage} = require('../electron/saved-send.cjs');
  return checkPrior({accountKey:f.scope.account, conversationId:f.scope.conversation, action:'verify_prior',
    priorTransactionId:f.scope.prior, revision:f.scope.revision},
    {...f.opts,root:f.dir,current:() => true, readRecord, writeRecord, acknowledgedMessage});
}

test('an unclaimed review pins both original records across replacement and restart', async t => {
  const f = fixture(t);
  await f.review();
  const before = f.opens;
  const user = f.node('user',f.a.text,f.head);
  f.node('assistant','Unrelated answer',user);
  await assert.rejects(f.lookup(f.a));
  const replacement = {...f.click,parentId:f.head};
  for (const file of ['active', f.scope.prior]) writeRecord(f.file(file), replacement);
  f.scope.revision = hash(JSON.stringify(replacement));
  await assert.rejects(f.lookup(f.a));
  await assert.rejects(verifyOriginal(f));
  await assert.rejects(f.review());
  assert.equal(f.read('prior-proof'),null);
  assert.equal(f.read('review-result-' + f.scope.prior),null);
  assert.equal(f.opens,before);
  for (const file of ['active', f.scope.prior]) writeRecord(f.file(file), f.click);
  const id = genuineOriginal(f);
  const receipt = await f.lookup(f.a);
  assert.equal(receipt.userMessageId,id);
  assert.deepEqual(receipt.clickEvidence,evidence(f.click));
  unchanged(f);
});

test('a status reader that started before review must still pass the original fence', async t => {
  const f = fixture(t);
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const sender = new SavedSender({...f.opts,readHistory:async () => {
    waiting.resolve();
    await release.promise;
    return f.opts.readHistory();
  }});
  const pending = sender.send({...f.a,reconcileOnly:true});
  await waiting.promise;
  try {
    await f.review();
    const user = f.node('user',f.a.text,f.head);
    f.node('assistant','Different answer',user);
    const other = {...f.click,parentId:f.head};
    for (const key of ['active',f.scope.prior]) writeRecord(f.file(key),other);
  } finally { release.resolve(); }
  await assert.rejects(pending);
  assert.equal(f.read('prior-proof'),null);
  assert.equal(f.clicks,0);
});

test('a missing first observation cannot authorize a separate click', async t => {
  const f = fixture(t);
  await f.review();
  fs.unlinkSync(f.file('decision-' + f.scope.prior));
  await assert.rejects(f.send());
  unchanged(f);
});

for (const [flag,value] of Object.entries({has_more:true,truncated:true,is_complete:false,
  next_cursor:'page2',pagination:{has_more:true},partial:true})) {
  test('no proof or ordinary admission from ' + flag + ', exact A can recover', async t => {
    const f = fixture(t);
    await f.review();
    const id = genuineOriginal(f);
    f.graph[flag] = value;
    const files = fs.readdirSync(f.journal);
    await assert.rejects(verifyOriginal(f));
    await assert.rejects(f.lookup(f.a));
    await assert.rejects(f.sender().send(f.b));
    assert.deepEqual(fs.readdirSync(f.journal),files);
    unchanged(f);
    delete f.graph[flag];
    assert.equal((await verifyOriginal(f)).priorMessageId,id);
    f.graph[flag] = value;
    await assert.rejects(f.sender().send(f.b));
    assert.equal(f.read(f.b.transactionId), null);
    delete f.graph[flag];
    const result = await f.lookup(f.a);
    assert.deepEqual(result.clickEvidence,evidence(f.click));
    assert.equal(result.userMessageId,id);
    unchanged(f);
  });

  test('no late A or B settlement from ' + flag + ', both recover without replay', async t => {
    const f = fixture(t);
    await f.review();
    await f.send();
    const b = f.read('active');
    const bId = f.node('user',f.b.text,f.head);
    f.node('assistant','B answer',bId);
    for (const [request,original] of [[f.b,b],[f.a,f.click]]) {
      const id = request === f.b ? bId : genuineOriginal(f);
      const before = fs.readdirSync(f.journal);
      f.graph[flag] = value;
      await assert.rejects(f.lookup(request));
      assert.deepEqual(fs.readdirSync(f.journal),before);
      delete f.graph[flag];
      const result = await f.lookup(request);
      assert.equal(result.userMessageId,id);
      assert.deepEqual(result.clickEvidence,evidence(original));
    }
    assert.deepEqual(f.read(f.scope.prior),f.click);
    assert.equal(f.clicks,1);
  });
}

test('final read of an ordinary follow-up cannot advance A on a partial result', async t => {
  const f = fixture(t);
  await f.review();
  const id = genuineOriginal(f);
  await verifyOriginal(f);
  f.opts.openConversation = async () => ({
    prepare:async () => {f.graph.truncated = true;},
    submit:async () => {f.clicks++;}, close:async () => {}
  });
  await assert.rejects(f.sender().send(f.b));
  unchanged(f);
  delete f.graph.truncated;
  f.opts.openConversation = async () => ({
    prepare:async () => {},
    submit:async text => {f.clicks++; f.node('user',text,f.graph.current_node); return {outcome:'click_returned'};},
    close:async () => {}
  });
  assert.equal((await f.sender().send(f.b)).status,'accepted');
  const old = await f.lookup(f.a);
  assert.equal(old.userMessageId,id);
  assert.deepEqual(old.clickEvidence,evidence(f.click));
  assert.equal(f.clicks,1);
});

test('a complete-looking graph cannot override a partial history envelope', async t => {
  const f = fixture(t);
  const read = f.opts.readHistory;
  const incomplete = async () => ({...await read(), hasNextPage:true});
  f.opts.readHistory = incomplete;
  await assert.rejects(f.review());
  assert.equal(f.read('decision-' + f.scope.prior), null);
  f.opts.readHistory = read;
  await f.review();
  const id = genuineOriginal(f);
  f.opts.readHistory = incomplete;
  await assert.rejects(verifyOriginal(f));
  await assert.rejects(f.lookup(f.a));
  assert.equal(f.read('review-result-' + f.scope.prior), null);
  assert.equal(f.read('prior-proof'), null);
  f.opts.readHistory = read;
  assert.equal((await f.lookup(f.a)).userMessageId, id);
  unchanged(f);
});
