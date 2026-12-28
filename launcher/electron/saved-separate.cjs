// Private, dormant guard 3. Only a trusted host can supply the synchronous
// owner and one-invocation claim readers. No ordinary request options, public
// route, environment switch, background retry or client-supplied observation.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual: equal} = require('node:util');
const {requireEvidence: check, reserve, decisionPath, outcomePath, checkReview, reviewPin} = require('./saved-decision.cjs');

const hash = s => createHash('sha256').update(s).digest('hex');
const digest = v => hash(JSON.stringify(v));
const hex = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const shape = (o, keys) => o && equal(Object.keys(o).sort(), keys.split(' ').sort());
const plain = s => typeof s === 'string' && !!s.trim() && !s.includes('\0') &&
  Buffer.byteLength(s) <= 12000 && Buffer.from(s).toString() === s;
const normalized = s => s.normalize('NFKC').replace(/\s+/gu, ' ').trim();

function scopeFor(host, text) {
  const s = structuredClone(host.scope());
  check(shape(s, 'workspace thread account conversation source_revision draft_revision owner session originalText prior revision candidate_hash') &&
    [s.workspace, s.thread, s.account, s.source_revision, s.draft_revision, s.owner, s.session, s.prior, s.revision].every(hex) &&
    uuid(s.conversation) && s.thread === hash('["chatgpt-web", "' + s.account + '", "' + s.conversation + '"]') &&
    plain(text) && plain(s.originalText) && hash(text) === s.candidate_hash &&
    s.originalText !== text && normalized(s.originalText) !== normalized(text));
  return s;
}

function claimed(host, request, now) {
  const c = structuredClone(host.claim());
  check(shape(c, 'operation token issued expires transaction binding') && c.operation === 'claimed' &&
    uuid(c.token) && hex(c.transaction) && c.transaction === request.transactionId && hex(c.binding) &&
    Number.isSafeInteger(c.issued) && Number.isSafeInteger(c.expires) &&
    c.issued <= now && now < c.expires && c.expires - c.issued <= 120000);
  return c;
}

// Require the whole available tree, not just the current ancestry. Unsupported
// user content might contain a match. Never discard it and infer absence.
function graph(data, s, a, text) {
  const nodes = data.mapping, head = data.current_node;
  check((data.id === undefined || data.id === s.conversation) &&
    (data.conversation_id === undefined || data.conversation_id === s.conversation) &&
    !data.is_archived && !data.is_deleted && !data.is_temporary && !data.has_more &&
    !data.next_cursor && !data.truncated && data.is_complete !== false &&
    !Array.isArray(nodes) && uuid(head) && head !== a.parentId && Object.hasOwn(nodes, a.parentId));
  const keys = Object.keys(nodes);
  check(keys.length > 1 && keys.length <= 50000);
  const roots = [];
  for (const key of keys) {
    const n = nodes[key], m = n?.message;
    check(n?.id === key && (uuid(key) || key === 'client-created-root') && Array.isArray(n.children));
    if (n.parent === null) roots.push(key);
    else check(uuid(key) && Object.hasOwn(nodes, n.parent));
    if (m === null) { check(n.parent === null); continue; }
    check(m?.id === key && ['system','assistant','tool','user','developer'].includes(m.author?.role) &&
      m.status === 'finished_successfully' && m.metadata?.is_complete !== false);
    if (m.author.role !== 'user') continue;
    const parts = m.content?.parts;
    check(m.content?.content_type === 'text' && Array.isArray(parts) && parts.length === 1 &&
      typeof parts[0] === 'string' && (!m.metadata?.attachments ||
        Array.isArray(m.metadata.attachments) && !m.metadata.attachments.length) &&
      normalized(parts[0]) !== normalized(s.originalText) && normalized(parts[0]) !== normalized(text));
  }
  check(roots.length === 1);
  const seen = new Set();
  while (roots.length) {
    const id = roots.pop();
    check(!seen.has(id));
    seen.add(id);
    for (const child of nodes[id].children) {
      check(uuid(child) && nodes[child]?.parent === id);
      roots.push(child);
    }
  }
  const answer = nodes[head].message;
  check(seen.size === keys.length && !nodes[head].children.length &&
    answer?.author.role === 'assistant' && answer.end_turn === true &&
    !answer.metadata?.is_visually_hidden_from_conversation && answer.content?.content_type === 'text' &&
    Array.isArray(answer.content.parts) && answer.content.parts.some(p => typeof p === 'string' && p.trim()) &&
    Number.isFinite(answer.create_time) && answer.create_time * 1000 > Date.parse(a.createdAt));
}

function original(dir, s, read, pinned = false) {
  const a = read(path.join(dir, 'active.json'));
  check(shape(a, 'version accountKey conversationId transactionId parentId status textHash createdAt submitOutcome') &&
    a.version === 1 && a.accountKey === s.account && a.conversationId === s.conversation &&
    a.transactionId === s.prior && a.status === 'submitting' && a.submitOutcome === 'click_returned' &&
    uuid(a.parentId) && typeof a.createdAt === 'string' && new Date(a.createdAt).toISOString() === a.createdAt &&
    hash(s.originalText) === a.textHash && digest(a) === s.revision &&
    digest(read(path.join(dir, s.prior + '.json'))) === s.revision && !read(path.join(dir, 'prior-proof.json')) &&
    !read(outcomePath(dir, s.prior)) && !read(path.join(dir, 'verified-' + s.prior + '.json')));
  checkReview(dir, a, read, pinned);
  // A crash or a concurrent producer may have left an orphan transaction.
  let count = 0;
  const names = fs.opendirSync(dir);
  try {
    for (let entry; (entry = names.readSync());) {
      check(++count <= 10000);
      const name = entry.name;
      if (name === 'active.json' || name === s.prior + '.json' || /^verified-[0-9a-f]{64}\.json$/.test(name)) continue;
      if (name === 'decision-' + s.prior + '.json') continue;
      if (/^(decision|review-result)-[0-9a-f]{64}\.json$/.test(name)) {
        const other = read(path.join(dir, name));
        check(other?.kind === 'verified' || (other?.kind === 'reviewed' &&
          read(outcomePath(dir, other.click.transactionId))?.kind === 'verified'));
        continue;
      }
      check(/^[0-9a-f]{64}\.json$/.test(name));
      const row = read(path.join(dir, name));
      check(row?.status === 'accepted' && row.transactionId + '.json' === name &&
        row.accountKey === s.account && row.conversationId === s.conversation && uuid(row.userMessageId));
    }
  } finally { names.closeSync(); }
  return a;
}

function observation(s, a, data, raw) {
  const click = {account:s.account, conversation:s.conversation, transaction:s.prior, revision:s.revision,
    pair_digest:digest([a,a]), text_digest:a.textHash, status:a.status, outcome:a.submitOutcome,
    native_message:null, kind:'plain_text'};
  const snapshot = {workspace:s.workspace, thread:s.thread, account:s.account, conversation:s.conversation,
    source_revision:s.source_revision, branch_head:data.current_node, draft_revision:s.draft_revision,
    candidate_hash:s.candidate_hash, active:click, receipt:{...click}, guard:3, grant_current:true,
    complete_history:true, newer_completed_answer:true, prior_matches:0, idle:true, sole_unresolved:true,
    plain_text_only:true, distinct:true};
  return {snapshot, binding:digest(['guard-3', s.owner, s.session, hash(raw), snapshot])};
}

async function separate(sender, text, request, io) {
  const host = sender.reviewHost, root = sender.directory;
  check(host && path.isAbsolute(sender.directory) && !sender.busy);
  sender.busy = true;
  let ui;
  try {
    const s = scopeFor(host, text);
    const dir = path.join(sender.directory, hash(s.account + ':' + s.conversation));
    const directories = () => [root, dir].map(name => {
      const st = fs.lstatSync(name, {bigint:true});
      check(st.isDirectory() && st.uid === BigInt(process.getuid()) && !(st.mode & 0o077n));
      return [st.dev, st.ino];
    });
    const pinnedDirectories = directories();
    const a = original(dir, s, io.read, !!request);
    const c = request ? claimed(host, request, Date.now()) : null;
    if (c) check(c.transaction !== s.prior && request.accountKey === s.account &&
      request.conversationId === s.conversation && !io.read(decisionPath(dir, c.transaction)));
    const current = () => {
      check(sender.reviewHost === host && sender.directory === root && equal(directories(), pinnedDirectories));
      check(equal(scopeFor(host, text), s) && (!ui || ui.sameSession() === true));
      if (c) check(equal(claimed(host, request, Date.now()), c));
    };
    const sample = async prepared => {
      current();
      check(await ui.verifySeparate(prepared, text) === true);
      const page = await sender.readHistory(s.conversation);
      check(page.version === 1 && page.accountKey === s.account && typeof page.raw === 'string' &&
        Buffer.byteLength(page.raw) <= 32 * 1024 * 1024);
      const data = io.history(page, {accountKey:s.account, conversationId:s.conversation});
      graph(data, s, a, text);
      // Authoritative archive.normalize, including all branch node digests.
      check(await host.revisionFor(page.raw) === s.source_revision);
      check(await sender.verifyAccount() === s.account);
      current();
      check(equal(original(dir, s, io.read, !!request), a));
      const result = observation(s, a, data, page.raw);
      if (c) check(result.binding === c.binding);
      return result;
    };
    check(await sender.verifyAccount() === s.account);
    current();
    ui = await sender.openConversation(s.conversation, text, []);
    const before = await sample(false);
    if (!c) {
      // No draft, send authority or acceptance. Persist the exact original
      // evidence before handing a review to Core. Idempotent across owners.
      reserve(decisionPath(dir, s.prior), reviewPin(a), io.read);
      current();
      check(equal(original(dir, s, io.read, true), a));
      return before;
    }
    current();
    await ui.prepareSeparate(text);
    await sample(true);
    // The last fetch is independent of the post-preparation sample.
    const final = await sample(true);
    const next = {...io.identity(request), reviewedFrom:s.prior, parentId:final.snapshot.branch_head,
      status:'submitting', createdAt:new Date().toISOString()};
    const claim = {kind:'separate', original:a, next, binding:c.binding, tokenHash:hash(c.token)};
    const fence = outcomePath(dir, s.prior);
    const file = path.join(dir, c.transaction + '.json'), active = path.join(dir, 'active.json');
    current();
    check(reserve(fence, claim, io.read));
    check(reserve(file, next, io.read));
    const pinned = record => {
      checkReview(dir, a, io.read, true);
      check(equal(io.read(fence), claim) && equal(io.read(active), record) &&
        equal(io.read(file), next) && equal(io.read(path.join(dir, s.prior + '.json')), a) &&
        !io.read(path.join(dir, 'prior-proof.json')));
      current();
    };
    pinned(a);
    io.write(active, next);
    pinned(next);
    // No await from the final comparison to starting the exact renderer
    // operation. All failures after reservation are status-only.
    check((await ui.submitSeparate(text))?.outcome === 'click_returned');
    pinned(next);
    const returned = {...next, submitOutcome:'click_returned'};
    io.write(file, returned);
    io.write(active, returned);
    return {version:1, status:'uncertain', error:'saved_send_uncertain'};
  } catch {
    throw Object.assign(new Error('saved_send_uncertain'), {code:'saved_send_uncertain'});
  } finally {
    try { await ui?.close(); } finally { sender.busy = false; }
  }
}

module.exports = {separate};
