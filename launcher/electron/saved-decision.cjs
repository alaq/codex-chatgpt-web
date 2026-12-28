// A positive guard-2 proof and a separate guard-3 claim for the same
// unresolved click are mutually exclusive. Writers must agree even across
// processes. The decision is immutable. Never age out or delete a torn fence.
const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual: equal} = require('node:util');

function requireEvidence(ok) {
  if (!ok) throw Object.assign(new Error('saved_send_uncertain'), {code:'saved_send_uncertain'});
}

function decisionPath(dir, id) {
  requireEvidence(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));
  return path.join(dir, 'decision-' + id + '.json');
}

function reserve(file, value, readRecord) {
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    requireEvidence(equal(readRecord(file), value));
    return false;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const dirFD = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(dirFD); } finally { fs.closeSync(dirFD); }
  requireEvidence(equal(readRecord(file), value));
  return true;
}

// Even if two status readers observe different source snapshots, a native
// ID can belong to at most one side of this pair.
function pinMessage(dir, prior, transaction, id, readRecord) {
  requireEvidence(typeof prior === 'string' && /^[a-f0-9]{64}$/.test(prior) &&
    typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id));
  reserve(path.join(dir, 'message-' + prior + '-' + id + '.json'), {transaction}, readRecord);
}

// A guard-2 proof can only be published for the actual active transaction.
// No sidecar for family sends, which never qualify for separate review.
function pinVerified(dir, record, proof, readRecord) {
  if (record.family !== undefined) return;
  if (record.reviewedFrom !== undefined) {
    pinMessage(dir, record.reviewedFrom, record.transactionId, proof.priorMessageId, readRecord);
  }
  // A direct sender may have stopped after fencing its observed ID but
  // before writing acceptance. Only that ID can pass fresh guard-2 proof.
  reserve(decisionPath(dir, record.transactionId), {
    kind:'verified', revision:proof.revision, userMessageId:proof.priorMessageId
  }, readRecord);
}

function decision(dir, id, readRecord) {
  const value = readRecord(decisionPath(dir, id));
  if (!value || value.kind === 'verified') return null;
  requireEvidence(value.kind === 'separate' && value.original?.transactionId === id &&
    typeof value.next?.transactionId === 'string' && /^[a-f0-9]{64}$/.test(value.next.transactionId) &&
    value.next.reviewedFrom === id && value.next.transactionId !== id &&
    equal(readRecord(path.join(dir, id + '.json')), value.original));
  return value;
}

function checkNext(dir, record, readRecord) {
  if (record?.reviewedFrom === undefined) return;
  const claim = decision(dir, record.reviewedFrom, readRecord);
  requireEvidence(claim && equal(record, {...claim.next, submitOutcome:'click_returned'}));
}

module.exports = {requireEvidence, decisionPath, reserve, pinMessage, pinVerified, decision, checkNext};
