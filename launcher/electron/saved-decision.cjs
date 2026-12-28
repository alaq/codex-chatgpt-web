// A positive guard-2 proof and a separate guard-3 claim for the same
// unresolved click are mutually exclusive. Writers must agree even across
// processes. The decision is immutable. Never age out or delete a torn fence.
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const path = require('node:path');
const {isDeepStrictEqual: equal} = require('node:util');

function requireEvidence(ok) {
  if (!ok) throw Object.assign(new Error('saved_send_uncertain'), {code:'saved_send_uncertain'});
}

function checkedId(id) {
  requireEvidence(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));
  return id;
}

function decisionPath(dir, id) {
  return path.join(dir, 'decision-' + checkedId(id) + '.json');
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

// Commit the identity before returning a successful observation. The same
// exclusive path is already used by a late direct sender. If review wins,
// only a strict proof or a separate claim can fill the second slot.
function outcomePath(dir, id) {
  return path.join(dir, 'review-result-' + checkedId(id) + '.json');
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function clickEvidence(record) {
  const {accountKey, conversationId, transactionId, textHash} = record;
  return {version:1, accountKey, conversationId, transactionId, textHash,
    revision:digest(record), pairDigest:digest([record, record])};
}

function reviewPin(record) {
  return {kind:'reviewed', click:clickEvidence(record)};
}

function checkReview(dir, record, read, required = false) {
  const {transactionId:id} = record;
  const pin = read(decisionPath(dir, id));
  if (!pin && !required) return;
  requireEvidence(equal(pin, reviewPin(record)));
}

function resolved(dir, id, read) {
  const marker = read(decisionPath(dir, id));
  const result = read(outcomePath(dir, id));
  if (marker?.kind !== 'reviewed') {
    // Never reinterpret an orphaned outcome as an ordinary transaction.
    requireEvidence(!result && (!marker || marker.kind === 'verified'));
    return marker;
  }
  const row = read(path.join(dir, id + '.json'));
  requireEvidence(row?.transactionId === id);
  let original = row;
  if (row.status === 'accepted') {
    // Ordinary follow-up promotion is the only possible journal change.
    const {userMessageId, attachmentIDs, ...rest} = row;
    requireEvidence(result?.kind === 'verified' && result.userMessageId === userMessageId &&
      equal(attachmentIDs, []));
    original = {...rest, status:'submitting'};
  }
  requireEvidence(equal(marker, reviewPin(original)));
  if (result?.kind === 'verified') requireEvidence(result.revision === marker.click.revision);
  return result;
}

// Only attest a previously promoted receipt if a durable decision binds
// both the native ID and the exact pre-acceptance record. No legacy upgrade.
function acceptedEvidence(dir, row, read) {
  if (row.version !== 1 || row.attachments || row.submitOutcome !== 'click_returned') return {};
  const verified = resolved(dir, row.transactionId, read);
  const {userMessageId, attachmentIDs, ...rest} = row;
  if (verified?.kind !== 'verified') return {};
  const click = clickEvidence({...rest, status:'submitting'});
  requireEvidence(verified.userMessageId === userMessageId && verified.revision === click.revision &&
    equal(attachmentIDs, []));
  return {clickEvidence:click};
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
  const first = decisionPath(dir, record.transactionId);
  let file = first;
  if (readRecord(first)?.kind === 'reviewed') {
    checkReview(dir, record, readRecord, true);
    file = outcomePath(dir, record.transactionId);
  }
  reserve(file, {
    kind:'verified', revision:proof.revision, userMessageId:proof.priorMessageId
  }, readRecord);
}

function decision(dir, id, readRecord) {
  const value = resolved(dir, id, readRecord);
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

module.exports = {requireEvidence, decisionPath, reserve, pinMessage, pinVerified, decision, checkNext,
  outcomePath, checkReview, reviewPin, clickEvidence, acceptedEvidence};
