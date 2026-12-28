// Only the signed-in source can identify the earlier click. Persist a
// separate proof without changing either original journal during the check.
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
  requireProof(record && (record.family === undefined ? record.version === 1 : record.version === 2 && validFamily(record.family))
    && record.status === 'submitting' && record.submitOutcome === 'click_returned'
    && record.accountKey === target.accountKey && record.conversationId === target.conversationId
    && hash(record.transactionId) && hash(record.textHash) && uuid(record.parentId)
    && !record.attachments && !record.attachmentHash && !record.uploadedAttachmentNames
    && !record.error && !record.userMessageId && typeof record.createdAt === 'string'
    && Number.isFinite(Date.parse(record.createdAt)));
  requireProof(isDeepStrictEqual(record, readRecord(path.join(dir, record.transactionId + '.json'))));
  return record;
}

function verifiedChild(data, record, acknowledgedMessage) {
  // Require the normal sender's unique receipt plus an exact text-only
  // direct child on the displayed branch and a finished answer. A later
  // response or matching words elsewhere cannot settle an earlier click.
  requireProof((data.conversation_id || data.id) === record.conversationId
    && (data.id === undefined || data.id === record.conversationId)
    && data.mapping && typeof data.mapping === 'object' && !Array.isArray(data.mapping));
  const id = acknowledgedMessage(data, record);
  const nodes = data.mapping;
  const node = nodes[id], m = node?.message;
  requireProof(uuid(id) && node?.id === id && m?.id === id && node.parent === record.parentId
    && nodes[record.parentId]?.id === record.parentId && m.author?.role === 'user'
    && m.status === 'finished_successfully' && !m.metadata?.is_visually_hidden_from_conversation
    && m.content?.content_type === 'text' && Array.isArray(m.content.parts) && m.content.parts.length === 1
    && typeof m.content.parts[0] === 'string' && digest(m.content.parts[0]) === record.textHash
    && (m.metadata?.attachments == null || Array.isArray(m.metadata.attachments) && !m.metadata.attachments.length));
  const elapsed = m.create_time * 1000 - Date.parse(record.createdAt);
  requireProof(Number.isFinite(m.create_time) && elapsed >= 0 && elapsed <= 30000);
  for (const [key, other] of Object.entries(nodes)) {
    if (key === id) continue;
    requireProof(other?.message?.id !== id && other?.id !== id);
    if (other?.message?.author?.role !== 'user') continue;
    const parts = other.message.content?.parts;
    requireProof(other.parent !== record.parentId && !(Array.isArray(parts)
      && digest(parts.filter(v => typeof v === 'string').join('\n')) === record.textHash));
  }
  const head = nodes[data.current_node]?.message;
  requireProof(head?.author?.role === 'assistant' && head.status === 'finished_successfully'
    && head.end_turn === true && head.metadata?.is_complete !== false);
  const seen = new Set();
  for (let key = data.current_node; key !== id; key = nodes[key].parent) {
    requireProof(uuid(key) && nodes[key]?.id === key && !seen.has(key) && nodes[key].message?.author?.role !== 'user');
    seen.add(key);
  }
  // The same words, or even the same user ID under a different visible
  // answer, must never substitute for the verified branch.
  const branch = digest(JSON.stringify([[...seen], id, m.create_time, record.parentId]));
  return {priorMessageId: id, branch};
}

function proofFor(root, target, data, readRecord, acknowledgedMessage) {
  const record = pinnedRecord(root, target, readRecord);
  return {version: 1, accountKey: record.accountKey, conversationId: record.conversationId,
    priorTransactionId: record.transactionId, revision: digest(JSON.stringify(record)),
    ...verifiedChild(data, record, acknowledgedMessage)};
}

function revalidatePrior(root, target, data, proof, readRecord, acknowledgedMessage) {
  requireProof(isDeepStrictEqual(proof, proofFor(root, target, data, readRecord, acknowledgedMessage)));
}

// An ordinary lookup for the original request must preserve exactly the
// same proof as an explicit check, even across a fresh sender process.
function rememberProof(root, proof, readRecord, writeRecord) {
  const file = path.join(root, digest(proof.accountKey + ':' + proof.conversationId), 'prior-proof.json');
  const previous = readRecord(file);
  if (previous !== null) requireProof(isDeepStrictEqual(previous, proof));
  else writeRecord(file, proof);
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
  requireProof(result.version === 1 && result.accountKey === accountKey && await verifyAccount() === accountKey);
  const proof = proofFor(root, target, JSON.parse(result.raw), readRecord, acknowledgedMessage);
  requireProof(current() && proof.revision === pin.revision && proof.priorTransactionId === pin.priorTransactionId);
  if (record.family) requireProof(familyScope(target) === record.family.scope);
  rememberProof(root, proof, readRecord, writeRecord);
  return {...pin, priorMessageId: proof.priorMessageId};
}

module.exports = {checkPrior, revalidatePrior, proofFor, rememberProof};
