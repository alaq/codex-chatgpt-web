// Only the signed-in source can identify the earlier click. Persist a
// separate proof without changing either original journal during the check.
const {pinVerified, checkNext, decision} = require('./saved-decision.cjs');
const {validFamily} = require('./saved-family.cjs');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');

const digest = text => createHash('sha256').update(text).digest('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
function requireProof(condition) {
  if (!condition) throw new Error('saved_prior_unconfirmed');
}

function pinnedRecord(root, target, readRecord) {
  const dir = path.join(root, digest(target.accountKey + ':' + target.conversationId));
  for (const name of [root, dir]) {
    const stat = fs.lstatSync(name);
    requireProof(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  }
  const record = readRecord(path.join(dir, 'active.json'));
  requireProof(record && (record.family === undefined ? record.version === 1 : record.version === 3 && validFamily(record.family))
    && record.status === 'submitting' && record.submitOutcome === 'click_returned'
    && record.accountKey === target.accountKey && record.conversationId === target.conversationId
    && hash(record.transactionId) && hash(record.textHash) && uuid(record.parentId)
    && !record.attachments && !record.attachmentHash && !record.uploadedAttachmentNames
    && !record.error && !record.userMessageId && typeof record.createdAt === 'string'
    && Number.isFinite(Date.parse(record.createdAt)));
  requireProof(isDeepStrictEqual(record, readRecord(path.join(dir, record.transactionId + '.json'))));
  requireProof(!decision(dir, record.transactionId, readRecord));
  checkNext(dir, record, readRecord);
  return record;
}

function exactText(m, textHash) {
  return Number.isFinite(m.create_time)
    && m.status === 'finished_successfully' && m.metadata?.is_complete !== false
    && !m.metadata?.is_visually_hidden_from_conversation
    && m.content?.content_type === 'text' && Array.isArray(m.content.parts) && m.content.parts.length === 1
    && typeof m.content.parts[0] === 'string' && digest(m.content.parts[0]) === textHash
    && (m.metadata?.attachments == null || Array.isArray(m.metadata.attachments) && !m.metadata.attachments.length);
}

function finishedAnswer(head) {
  return head?.author?.role === 'assistant' && head.status === 'finished_successfully'
    && head.end_turn === true && head.metadata?.is_complete !== false;
}

// A unique child in one page proves nothing about the omitted branches.
// Missing flags are normal for legacy complete graphs. Malformed explicit
// completeness flags and any active continuation cursor fail closed.
function completeHistory(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  for (const key of ['has_more','hasMore','has_next_page','hasNextPage','has_more_nodes',
    'truncated','is_truncated','isTruncated','partial','is_partial','isPartial','incomplete']) {
    if (Object.hasOwn(data, key) && data[key] !== false) return false;
  }
  for (const key of ['is_complete','isComplete','complete']) {
    if (Object.hasOwn(data, key) && data[key] !== true) return false;
  }
  for (const key of ['next_cursor','nextCursor','next_page','nextPage','next',
    'next_page_token','nextPageToken','continuation_token','continuationToken']) {
    if (data[key] != null && data[key] !== '') return false;
  }
  return data.pagination == null && data.page_info == null && data.pageInfo == null;
}

function verifiedChild(data, record, acknowledgedMessage, allowPending) {
  requireProof(completeHistory(data));
  // Acceptance needs a unique visible user child on the current branch.
  // Releasing a prior click for another submission also needs a finished answer.
  requireProof((data.conversation_id || data.id) === record.conversationId
    && (data.id === undefined || data.id === record.conversationId)
    && data.mapping && typeof data.mapping === 'object' && !Array.isArray(data.mapping));
  const id = acknowledgedMessage(data, record);
  const nodes = data.mapping;
  const node = nodes[id], m = node?.message;
  requireProof(uuid(id) && id !== record.parentId && node?.id === id && m?.id === id && node.parent === record.parentId
    && nodes[record.parentId]?.id === record.parentId && m.author?.role === 'user'
    && (nodes[record.parentId].message?.id === undefined || nodes[record.parentId].message.id === record.parentId)
    && exactText(m, record.textHash));
  const elapsed = m.create_time * 1000 - Date.parse(record.createdAt);
  requireProof(Number.isFinite(m.create_time) && elapsed >= 0 && elapsed <= 30000);
  let foundEarlier = false;
  for (const [key, other] of Object.entries(nodes)) {
    if (key === id) continue;
    requireProof(other?.message?.id !== id && other?.id !== id);
    if (other?.message?.author?.role !== 'user') continue;
    const parts = other.message.content?.parts;
    requireProof(other.parent !== record.parentId);
    if (Array.isArray(parts) && digest(parts.filter(v => typeof v === 'string').join('\n')) === record.textHash) {
      // A deliberate repeat immediately after a verified, completed answer
      // can have identical text. Only exempt the pinned original behind
      // that exact answer, never a sibling or a plausible match elsewhere.
      requireProof(record.family && uuid(key) && other.id === key && other.message.id === key
        && nodes[record.parentId].parent === key && finishedAnswer(nodes[record.parentId].message)
        && exactText(other.message, record.textHash)
        && record.earlierBranch === digest(JSON.stringify([[record.parentId], key, other.message.create_time, other.parent])));
      foundEarlier = true;
    }
  }
  if (record.earlierBranch !== undefined) requireProof(foundEarlier);
  const head = nodes[data.current_node]?.message;
  const complete = finishedAnswer(head);
  requireProof(complete || (allowPending && (data.current_node === id ||
    (head?.author?.role === 'assistant' && ['pending','in_progress'].includes(head.status)))));
  const seen = new Set();
  for (let key = data.current_node; key !== id; key = nodes[key].parent) {
    requireProof(uuid(key) && key !== record.parentId && nodes[key]?.id === key && !seen.has(key) && nodes[key].message?.author?.role !== 'user');
    requireProof(nodes[key].message?.id === undefined || nodes[key].message.id === key);
    seen.add(key);
  }
  // The same words, or even the same user ID under a different visible
  // answer, must never substitute for the verified branch.
  const branch = seen.size ? digest(JSON.stringify([[...seen], id, m.create_time, record.parentId])) : null;
  return {priorMessageId: id, branch, ...(record.family ? {userTime:m.create_time, pending:!complete} : {})};
}

function proofFor(root, target, data, readRecord, acknowledgedMessage, familyClick) {
  const record = pinnedRecord(root, target, readRecord);
  if (familyClick) requireProof(record.family && isDeepStrictEqual(record, familyClick));
  return {version: 1, accountKey: record.accountKey, conversationId: record.conversationId,
    priorTransactionId: record.transactionId, revision: digest(JSON.stringify(record)),
    ...verifiedChild(data, record, acknowledgedMessage, !!familyClick)};
}

function sameProof(previous, next) {
  // The only permitted progression is a pending assistant finishing for
  // this exact click, original native user ID, timestamp and destination.
  if (previous?.pending === true && Number.isFinite(previous.userTime) && hash(next.branch)) {
    // A user-only head can gain its first answer. Once observed, even
    // an in-progress assistant branch cannot be silently replaced.
    const branch = previous.branch === null ? null : next.branch;
    return isDeepStrictEqual(previous, {...next, pending:true, branch});
  }
  return isDeepStrictEqual(previous, next);
}

function revalidatePrior(root, target, data, proof, readRecord, acknowledgedMessage) {
  const complete = proofFor(root, target, data, readRecord, acknowledgedMessage);
  requireProof(sameProof(proof, complete));
  return complete;
}

// An ordinary lookup for the original request must preserve exactly the
// same proof as an explicit check, even across a fresh sender process.
function rememberProof(root, proof, readRecord, writeRecord) {
  const file = path.join(root, digest(proof.accountKey + ':' + proof.conversationId), 'prior-proof.json');
  const record = pinnedRecord(root, proof, readRecord);
  requireProof(record.transactionId === proof.priorTransactionId && digest(JSON.stringify(record)) === proof.revision);
  const previous = readRecord(file);
  if (previous !== null) requireProof(sameProof(previous, proof));
  if (!isDeepStrictEqual(previous, proof)) {
    pinVerified(path.dirname(file), record, proof, readRecord);
    writeRecord(file, proof);
  }
}

async function checkPrior(request, {root, readRecord, writeRecord, readHistory, verifyAccount, acknowledgedMessage, current, familyScope}) {
  const {accountKey, conversationId, action} = request;
  const target = {accountKey, conversationId};
  const identify = action === 'identify_prior';
  requireProof((identify || action === 'verify_prior') && hash(accountKey) && uuid(conversationId)
    && Object.keys(request).length === (identify ? 3 : 5) && path.isAbsolute(root) && current());
  const record = pinnedRecord(root, target, readRecord);
  if (record.family) requireProof(familyScope(target) === record.family.scope);
  const pin = {version: 1, guardVersion: 2, ...target, priorTransactionId: record.transactionId, revision: digest(JSON.stringify(record))};
  if (identify) return pin;
  requireProof(request.priorTransactionId === pin.priorTransactionId && request.revision === pin.revision);
  const result = await readHistory(conversationId);
  requireProof(completeHistory(result) && result.version === 1 && result.accountKey === accountKey && await verifyAccount() === accountKey);
  const proof = proofFor(root, target, JSON.parse(result.raw), readRecord, acknowledgedMessage);
  requireProof(current() && proof.revision === pin.revision && proof.priorTransactionId === pin.priorTransactionId);
  if (record.family) requireProof(familyScope(target) === record.family.scope);
  rememberProof(root, proof, readRecord, writeRecord);
  return {...pin, priorMessageId: proof.priorMessageId};
}

module.exports = {completeHistory, verifiedChild, checkPrior, revalidatePrior, proofFor, rememberProof};
