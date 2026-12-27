const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const history = require('../electron/saved-history.cjs');
let read;
history.readSavedHistory = (...args) => read(...args);
const {savedSendStatus, recordSendState} = require('../electron/saved-send.cjs');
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
  return {data, host, target, user, parent, answer, journals, record, identify, verify, status, envelope};
}

test('a newer refusal can only recover the original returned click and only its own chat', async t => {
  const f = fixture(t);
  const other = {...f.target, conversationId:randomUUID()};
  recordSendState(other, 'needs_recovery');
  assert.equal(f.status().phase, 'not_sent');
  const p = await f.identify();
  assert.equal(p.priorTransactionId, f.record.transactionId);
  assert.equal(f.status().phase, 'needs_recovery');
  assert.deepEqual(await f.verify(p), {...p, priorMessageId:f.user});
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
