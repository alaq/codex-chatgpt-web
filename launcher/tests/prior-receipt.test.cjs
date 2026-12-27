const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const history = require('../electron/saved-history.cjs');
let read;
history.readSavedHistory = (...args) => read(...args);
history.readSavedAccount = async host => host.accountKey;
const {SavedSender, savedSendStatus, recordSendState} = require('../electron/saved-send.cjs');
const hash = s => createHash('sha256').update(s).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-fixture-'));
  const saved = {...process.env};
  process.env.CODEX_WEB_GPT_SAVED_SEND_DIR = root;
  process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED = '1';
  t.after(() => {
    for (const k of ['CODEX_WEB_GPT_SAVED_SEND_DIR', 'CODEX_WEB_GPT_SAVED_SEND_ENABLED']) {
      if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k];
    }
    fs.rmSync(root, {recursive: true});
  });
  const host = {profile: 'development', browserInteractionMode: () => 'automatic',
    withManualOperation: async (_, call) => call()};
  const target = {accountKey: hash('fixture'), conversationId: randomUUID()};
  host.accountKey = target.accountKey;
  const dir = path.join(root, hash(target.accountKey + ':' + target.conversationId));
  fs.mkdirSync(dir, {mode: 0o700});
  const [parent, user, answer] = [randomUUID(), randomUUID(), randomUUID()];
  const record = {version: 1, ...target, parentId: parent, transactionId: hash(randomUUID()), textHash: hash('Example'),
    status: 'submitting', submitOutcome: 'click_returned', createdAt: new Date().toISOString()};
  const journals = ['active', record.transactionId].map(n => path.join(dir, n + '.json'));
  for (const file of journals) fs.writeFileSync(file, JSON.stringify(record), {mode: 0o600});
  const data = {conversation_id: target.conversationId, current_node: answer, mapping: {
    [parent]: {id: parent, message: {author:{role:'assistant'}}},
    [user]: {id: user, parent, message: {id:user, author:{role:'user'}, status:'finished_successfully',
      create_time: Date.parse(record.createdAt)/1000 + 1, content:{content_type:'text', parts:['Example']}}},
    [answer]: {id:answer, parent:user, message:{author:{role:'assistant'}, status:'finished_successfully', end_turn:true}},
  }};
  const status = (body = {}) => savedSendStatus(host, {...target, ...body});
  const identify = () => status({action:'identify_prior'});
  const verify = p => status({action:'verify_prior', priorTransactionId:p.priorTransactionId, revision:p.revision});
  const envelope = () => ({version:1, accountKey:target.accountKey, raw: JSON.stringify(data)});
  read = async (h, op) => {
    assert.equal(h, host);
    assert.deepEqual(op, {operation:'conversation', id:target.conversationId});
    return envelope();
  };
  recordSendState(target, 'needs_recovery');
  recordSendState(target, 'not_sent');
  return {root, data, host, target, user, parent, answer, journals, record, identify, verify, status, envelope};
}

test('a newer refusal can only recover the original returned click and only its own chat', async t => {
  const f = fixture(t);
  const other = {...f.target, conversationId:randomUUID()};
  recordSendState(other, 'needs_recovery');
  assert.equal(f.status().phase, 'not_sent');
  const p = await f.identify();
  assert.equal(p.priorTransactionId, f.record.transactionId);
  assert.equal(f.status().phase, 'needs_recovery');
  assert.deepEqual(await f.verify(p), {...p, priorMessageId:f.user, guardVersion:2});
  assert.equal(f.status().phase, 'complete');
  await assert.rejects(f.verify(p), /saved_prior_unconfirmed/);
  assert.equal(savedSendStatus(f.host, other).phase, 'needs_recovery');
  for (const file of f.journals) assert.equal(fs.readFileSync(file,'utf8'), JSON.stringify(f.record));
});

test('missing, ambiguous, stale or different source evidence cannot release a hold', async t => {
  const f = fixture(t);
  const p = await f.identify();
  const original = structuredClone(f.data);
  for (const change of [
    d => {delete d.mapping[f.user];},
    d => {d.conversation_id = randomUUID();},
    d => {d.mapping[f.user].parent = randomUUID();},
    d => {d.mapping[f.user].message.content.parts = ['Elsewhere'];},
    d => {d.mapping[f.user].message.create_time += 120;},
    d => {d.mapping[f.answer].parent = f.parent;},
    d => {d.mapping[f.answer].message.end_turn = false;},
    d => {d.mapping[randomUUID()] = structuredClone(d.mapping[f.user]);},
  ]) {
    Object.assign(f.data, structuredClone(original));
    change(f.data);
    await assert.rejects(f.verify(p), /saved_prior_unconfirmed/);
    assert.equal(f.status().phase, 'needs_recovery');
  }
  Object.assign(f.data, original);
  read = async () => ({...f.envelope(), accountKey:hash('wrong')});
  await assert.rejects(f.verify(p), /saved_prior_unconfirmed/);
  const clock = Date.now;
  try {
    Date.now = () => clock() + 1000000;
    assert.equal(f.status().phase, 'needs_recovery');
  } finally { Date.now = clock; }
  for (const file of f.journals) assert.equal(fs.readFileSync(file,'utf8'), JSON.stringify(f.record));
});

test('a replaced journal, mismatched pin or newer activity fences an in-flight check', async t => {
  const f = fixture(t);
  const p = await f.identify();
  await assert.rejects(f.verify({...p, priorTransactionId:hash('different')}), /saved_prior_unconfirmed/);
  await assert.rejects(f.verify({...p, revision:hash('changed')}), /saved_prior_unconfirmed/);
  read = async () => {
    fs.writeFileSync(f.journals[0], JSON.stringify({...f.record, transactionId:hash('next')}));
    return f.envelope();
  };
  await assert.rejects(f.verify(p), /saved_prior_unconfirmed/);
  assert.equal(f.status().phase, 'needs_recovery');
  fs.writeFileSync(f.journals[0], JSON.stringify(f.record));
  read = async () => { recordSendState(f.target, 'generating'); return f.envelope(); };
  await assert.rejects(f.verify(p), /saved_prior_unconfirmed/);
  assert.equal(f.status().phase, 'generating');
  await assert.rejects(f.identify(), /saved_prior_unconfirmed/);
  assert.equal(f.status().phase, 'generating');
});

test('no identity fallback, no send-shaped requests or unproven clicks', async t => {
  const f = fixture(t);
  await assert.rejects(f.status({action:'identify_prior', accountKey:hash('elsewhere')}), /saved_prior_unconfirmed/);
  await assert.rejects(f.status({action:'identify_prior', text:'Example'}), /saved_prior_unconfirmed/);
  f.host.browserInteractionMode = () => 'manual';
  await assert.rejects(f.identify(), /saved_prior_unconfirmed/);
  f.host.browserInteractionMode = () => 'automatic';
  for (const file of f.journals) fs.writeFileSync(file, JSON.stringify({...f.record, submitOutcome:'unknown'}));
  await assert.rejects(f.identify(), /saved_prior_unconfirmed/);
  assert.notEqual(f.status().phase, 'complete');
});

function retry(f, prepare = () => {}) {
  let opens = 0, clicks = 0;
  const request = {version:1,...f.target,transactionId:hash('next'),text:'Follow up',reconcileOnly:false};
  const sender = new SavedSender({directory:f.root, attempts:1,
    verifyAccount: async () => f.host.accountKey,
    readHistory: async id => {assert.equal(id, f.target.conversationId); return read(f.host, {operation:'conversation',id});},
    openConversation: async id => {
      assert.equal(id, f.target.conversationId);
      opens++;
      return {prepare, close:async()=>{}, submit:async()=>{
        clicks++;
        const child = randomUUID();
        f.data.mapping[child] = {id:child, parent:f.answer, message:{id:child,author:{role:'user'},
          content:{content_type:'text',parts:[request.text]}}};
        return {outcome:'click_returned'};
      }};
    }});
  return {request, send: (r = request) => sender.send(r), counts: () => [opens,clicks]};
}

function replace(f, age = 0) {
  const node = f.data.mapping[f.user], other = randomUUID();
  delete f.data.mapping[f.user];
  node.id = node.message.id = f.data.mapping[f.answer].parent = other;
  node.message.create_time -= age;
  f.data.mapping[other] = node;
}

test('verified ID survives a fresh sender and cannot be rebound by replay, recheck or explicit retry', async t => {
  const f = fixture(t);
  await f.verify(await f.identify());
  replace(f, 3600);
  const b = retry(f);
  await assert.rejects(b.send(), /uncertain_prior/);
  const original = {version:1,...f.target,transactionId:f.record.transactionId,text:'Example',reconcileOnly:true};
  await assert.rejects(b.send(original), /uncertain/);
  Object.values(f.data.mapping).find(n => n.message.author.role === 'user').message.create_time += 3600;
  await assert.rejects(retry(f).send(), /uncertain_prior/);
  recordSendState(f.target,'needs_recovery');
  await assert.rejects(f.verify(await f.identify()), /saved_prior_unconfirmed/);
  assert.deepEqual(b.counts(), [0,0]);
  for (const file of f.journals) assert.equal(fs.readFileSync(file,'utf8'), JSON.stringify(f.record));
});

for (const [reason, change] of Object.entries({
  replacement: f => replace(f),
  missing: f => {delete f.data.mapping[f.user];},
  ambiguous: f => {f.data.mapping[randomUUID()] = structuredClone(f.data.mapping[f.user]);},
  branch: f => {f.data.mapping[f.answer].parent = f.parent;},
  ancestry: f => {
    const id = randomUUID();
    f.data.mapping[id] = {id,parent:f.user,message:{author:{role:'assistant'}}};
    f.data.mapping[f.answer].parent = id;
  },
  version: f => {read = async () => ({...f.envelope(), version:2});},
  account: f => {read = async () => ({...f.envelope(), accountKey:hash('elsewhere')});},
  destination: f => {f.data.conversation_id = randomUUID();},
  journals: f => {
    for (const file of f.journals) fs.writeFileSync(file, JSON.stringify({...f.record,extra:'changed'}));
  },
  proof: f => { fs.unlinkSync(path.join(path.dirname(f.journals[0]),'prior-proof.json')); },
})) {
  test('final admission blocks a change during preparation: ' + reason, async t => {
    const f = fixture(t);
    await f.verify(await f.identify());
    const b = retry(f, () => change(f));
    await assert.rejects(b.send(), /saved_send_/);
    assert.deepEqual(b.counts(), [1,0]);
    for (const file of f.journals) assert.equal(JSON.parse(fs.readFileSync(file)).status, 'submitting');
  });
}

test('a receipt-only lookup never opens the next composer and an unchanged proof admits one explicit click', async t => {
  const f = fixture(t);
  const b = retry(f);
  await assert.rejects(b.send(), /uncertain_prior/);
  const missing = await b.send({...b.request,reconcileOnly:true});
  assert.equal(missing.error, 'saved_send_not_attempted');
  assert.deepEqual(b.counts(), [0,0]);
  await f.verify(await f.identify());
  assert.deepEqual(b.counts(), [0,0]);
  const result = await b.send();
  assert.equal(result.status, 'accepted');
  assert.notEqual(result.userMessageId, f.user);
  assert.equal((await b.send()).userMessageId, result.userMessageId);
  assert.equal((await b.send({...b.request,reconcileOnly:true})).userMessageId, result.userMessageId);
  assert.deepEqual(b.counts(), [1,1]);
  const a = JSON.parse(fs.readFileSync(f.journals[1]));
  assert.equal(a.transactionId, f.record.transactionId);
  assert.equal(a.userMessageId, f.user);
  assert.equal(a.status, 'accepted');
});

test('a malformed proof or disappearing original cannot be treated as an absent attempt', async t => {
  const f = fixture(t);
  await f.verify(await f.identify());
  const b = retry(f);
  const original = {version:1,...f.target,transactionId:f.record.transactionId,text:'Example',reconcileOnly:true};
  for (const file of f.journals) fs.unlinkSync(file);
  await assert.rejects(b.send(original), /uncertain/);
  fs.writeFileSync(path.join(path.dirname(f.journals[0]),'prior-proof.json'), 'null');
  await assert.rejects(b.send(), /invalid_record/);
  assert.deepEqual(b.counts(), [0,0]);
});

function lookup(f) {
  return {version:1,...f.target,transactionId:f.record.transactionId,text:'Example',reconcileOnly:true};
}

test('failed earlier check cannot be bypassed by ordinary lookup or replay after restart', async t => {
  const f = fixture(t);
  replace(f, 3600);
  await assert.rejects(f.verify(await f.identify()), /saved_prior_unconfirmed/);
  for (const reconcileOnly of [true, false]) {
    const a = retry(f);
    await assert.rejects(a.send({...lookup(f),reconcileOnly}), /saved_send_uncertain/);
    assert.deepEqual(a.counts(), [0,0]);
  }
  const b = retry(f);
  await assert.rejects(b.send(), /uncertain_prior/);
  assert.deepEqual(b.counts(), [0,0]);
  for (const file of f.journals) assert.deepEqual(JSON.parse(fs.readFileSync(file)), f.record);
});

test('ordinary lookup can pin a valid original but cannot rebind it after restart', async t => {
  const f = fixture(t);
  const a = retry(f);
  assert.equal((await a.send(lookup(f))).userMessageId, f.user);
  assert.deepEqual(a.counts(), [0,0]);
  replace(f);
  const b = retry(f);
  await assert.rejects(b.send(lookup(f)), /saved_send_uncertain/);
  await assert.rejects(b.send(), /uncertain_prior/);
  assert.deepEqual(b.counts(), [0,0]);
});

test('last history snapshot cannot authorize dispatch after a mid-read account swap', async t => {
  const f = fixture(t);
  await f.verify(await f.identify());
  let swapped = false;
  const b = retry(f, () => {
    read = async () => {
      const snapshot = f.envelope();
      f.host.accountKey = hash('different owner');
      swapped = true;
      return snapshot;
    };
  });
  await assert.rejects(b.send(), /saved_send_account_mismatch/);
  assert(swapped);
  assert.deepEqual(b.counts(), [1,0]);
  for (const file of f.journals) assert.deepEqual(JSON.parse(fs.readFileSync(file)), f.record);
});

test('an owner change during proof lookup prevents explicit and ordinary confirmation', async t => {
  const f = fixture(t);
  const pin = await f.identify();
  read = async () => {
    const snapshot = f.envelope();
    f.host.accountKey = hash('different owner');
    return snapshot;
  };
  await assert.rejects(f.verify(pin), /saved_prior_unconfirmed/);
  await assert.rejects(retry(f).send(lookup(f)), /saved_send_account_mismatch/);
  assert.equal(f.status().phase, 'needs_recovery');
});

test('ordinary lookup without a proof still needs the returned click and completed source branch', async t => {
  const f = fixture(t);
  for (const change of [
    () => {f.data.mapping[f.answer].message.end_turn = false;},
    () => {f.data.mapping[f.answer].message.end_turn = true; f.data.mapping[f.answer].parent = f.parent;},
    () => {
      f.data.mapping[f.answer].parent = f.user;
      for (const file of f.journals) fs.writeFileSync(file, JSON.stringify({...f.record,submitOutcome:'unknown'}));
    },
    () => {fs.unlinkSync(f.journals[1]);},
  ]) {
    change();
    const a = retry(f);
    await assert.rejects(a.send(lookup(f)), /saved_send_uncertain/);
    await assert.rejects(a.send(), /uncertain_prior/);
    assert.deepEqual(a.counts(), [0,0]);
  }
});

test('the last owner check cannot hide a change to the original journal', async t => {
  const f = fixture(t);
  await f.verify(await f.identify());
  const b = retry(f, () => {
    Object.defineProperty(f.host, 'accountKey', {get() {
      fs.writeFileSync(f.journals[1], JSON.stringify({...f.record, changed:true}));
      return f.target.accountKey;
    }});
  });
  await assert.rejects(b.send(), /uncertain_prior/);
  assert.deepEqual(b.counts(), [1,0]);
});
