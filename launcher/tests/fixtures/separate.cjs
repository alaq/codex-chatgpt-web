// Synthetic data only. No Electron, descriptor, service, network or owner state.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash, randomUUID} = require('node:crypto');
const {SavedSender, writeRecord, readRecord} = require('../../electron/saved-send.cjs');
const hash = s => createHash('sha256').update(s).digest('hex');

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'separate-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const account = overrides.account || hash('account'), conversation = overrides.conversation || randomUUID();
  const target = {version:1, accountKey:account, conversationId:conversation};
  const a = {...target, transactionId:overrides.prior || hash('attempt'), text:overrides.original || 'Original \nfixture'};
  const b = {...target, transactionId:hash('new key'), text:'New 🌱\nline'};
  const journal = path.join(dir, hash(account + ':' + conversation));
  fs.mkdirSync(journal, {mode:0o700});
  const file = name => path.join(journal, name + '.json');
  const [parent, other, head] = [randomUUID(), randomUUID(), randomUUID()];
  const now = Date.now() - 6000;
  const click = {...target, transactionId:a.transactionId, textHash:hash(a.text), status:'submitting',
    parentId:parent, createdAt:new Date(now).toISOString(), submitOutcome:'click_returned'};
  writeRecord(file(a.transactionId), click);
  writeRecord(file('active'), click);
  const graph = {conversation_id:conversation, current_node:head, mapping:{}};
  const node = (role, text, p, id = randomUUID(), time = Date.now()) => {
    graph.mapping[id] = {id, parent:p, children:[], message:{id, status:'finished_successfully',
      author:{role}, end_turn:role === 'assistant', content:{content_type:'text', parts:[text]}, create_time:time/1000}};
    if (p) graph.mapping[p].children.push(id);
    graph.current_node = id;
    return id;
  };
  node('assistant', 'Parent', null, parent, now - 1000);
  node('user', 'Independent later action', parent, other, now + 1000);
  node('assistant', 'Answer', other, head, now + 2000);
  const source = () => JSON.stringify(graph);
  const revisionFor = overrides.revisionFor || hash;
  const scope = {workspace:hash('scope'), account, conversation, owner:hash('owner'), session:hash('session'),
    thread:hash('["chatgpt-web", "' + account + '", "' + conversation + '"]'), source_revision:revisionFor(source()),
    draft_revision:hash('draft'), candidate_hash:hash(b.text), originalText:a.text, prior:a.transactionId,
    revision:hash(JSON.stringify(click))};
  const f = {a,b,dir,file,journal,scope,click,node,graph,head,parent,account,source,
    clicks:0, reads:0, opens:0, prepares:0, same:true, read:name => readRecord(file(name))};
  const opts = f.opts = {
    directory:dir, attempts:1, reviewHost:{scope:() => scope, claim:() => f.claim, revisionFor},
    verifyAccount:async () => f.account,
    readHistory:async () => {
      f.onRead?.(++f.reads);
      return {accountKey:account, version:1, raw:source()};
    },
    openConversation:async () => {
      f.opens++;
      return {sameSession:() => f.same, verifySeparate:async () => f.ready !== false,
        prepareSeparate:async () => { f.prepares++; f.onPrepare?.(); },
        submitSeparate:async text => { f.clicks++; f.onClick?.(text); return {outcome:'click_returned'}; },
        submit:async () => { f.clicks++; throw new Error('ordinary click'); }, close:async () => {}};
    }
  };
  f.sender = () => new SavedSender(opts);
  f.review = async () => {
    const observed = await f.sender().observeSeparate(f.b.text);
    f.claim = {token:randomUUID(), issued:Date.now(), expires:Date.now()+90000,
      operation:'claimed', transaction:f.b.transactionId, binding:observed.binding};
    f.reads = 0;
    return observed;
  };
  f.send = () => f.sender().sendSeparate(f.b);
  f.lookup = r => f.sender().send({...r, reconcileOnly:true});
  return f;
}
module.exports = {fixture,hash};
