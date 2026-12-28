// Separate from the task adapter: this continues an existing saved conversation.
// It never calls the Temporary Chat sender or forwards session credentials.
const families = require('./saved-family.cjs');
const fs = require("node:fs");
const {isDeepStrictEqual} = require('node:util');
const {decision, decisionPath, reserve, pinMessage, requireEvidence, clickEvidence, acceptedEvidence} = require('./saved-decision.cjs');
const {separate} = require('./saved-separate.cjs');
const {revalidatePrior, proofFor, rememberProof, verifiedChild, completeHistory} = require('./prior-receipt.cjs');
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { readSavedHistory, readSavedAccount } = require("./saved-history.cjs");

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const hash = text => createHash("sha256").update(text).digest("hex");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function fail(code) { const e = new Error(code); e.code = code; return e; }

function attachmentManifest(attachments) {
  if (attachments == null) return [];
  if (!Array.isArray(attachments) || attachments.length > 1) throw fail('saved_send_invalid_attachment');
  return attachments.map(a => {
    if (!a || typeof a.name !== 'string' || !a.name || a.name.length > 240 || /[\\/\x00-\x1f\x7f]/.test(a.name)
      || typeof a.mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(a.mimeType)
      || typeof a.data !== 'string' || a.data.length > 28 * 1024 * 1024
      || !HASH.test(a.sha256 || '') || Object.keys(a).some(k => !['name','mimeType','data','sha256'].includes(k))) throw fail('saved_send_invalid_attachment');
    const bytes = Buffer.from(a.data, 'base64');
    if (!bytes.length || bytes.length > 20 * 1024 * 1024 || bytes.toString('base64') !== a.data || hash(bytes) !== a.sha256) throw fail('saved_send_invalid_attachment');
    return {name: a.name, mimeType: a.mimeType, size: bytes.length, sha256: a.sha256};
  });
}

function validateRequest(r) {
  if (!r || typeof r !== "object" || Array.isArray(r) || r.version !== 1
    || !UUID.test(r.conversationId || "") || !HASH.test(r.accountKey || "") || !HASH.test(r.transactionId || "")
    || typeof r.text !== "string" || (!r.text.trim() && !r.attachments?.length) || Buffer.byteLength(r.text) > 12000 || r.text.includes("\0")
    || (r.reconcileOnly !== undefined && typeof r.reconcileOnly !== 'boolean')
    || Object.keys(r).some(k => !["version", "conversationId", "accountKey", "transactionId", "text", "attachments", "reconcileOnly", "family"].includes(k))) {
    throw fail("saved_send_invalid_request");
  }
  const attachments = attachmentManifest(r.attachments);
  if (r.family !== undefined && (attachments.length || !families.validFamily(r.family))) throw fail("saved_send_invalid_request");
  // A legacy sender must not settle or release a family-bound click by text.
  return { version: r.family ? 3 : 1, ...(r.family ? {family:r.family} : {}), conversationId: r.conversationId, accountKey: r.accountKey, transactionId: r.transactionId, textHash: hash(r.text),
    ...(attachments.length ? {attachments, attachmentHash: hash(JSON.stringify(attachments))} : {}) };
}

function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) || st.uid !== process.getuid()) throw fail("saved_send_unsafe_state_directory");
}
function readRecord(file, canonical = false) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o077) || st.uid !== process.getuid() || st.size > 4096) throw fail("saved_send_unsafe_record");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const bytes = fs.readFileSync(fd);
    const record = JSON.parse(bytes.toString("utf8"));
    if (canonical && !bytes.equals(Buffer.from(JSON.stringify(record)))) throw fail('saved_send_invalid_record');
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw fail('saved_send_invalid_record');
    return record;
  } finally { fs.closeSync(fd); }
}
function writeRecord(file, record) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  // The submitting record must survive a crash before the UI click is attempted.
  const dirFD = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(dirFD); } finally { fs.closeSync(dirFD); }
}

function checkedHistory(envelope, request) {
  if (envelope.accountKey !== request.accountKey) throw fail("saved_send_account_mismatch");
  const data = JSON.parse(envelope.raw);
  if (!completeHistory(envelope) || !completeHistory(data)) throw fail('saved_send_uncertain');
  if (request.family && data.id !== undefined && data.id !== request.conversationId) throw fail("saved_send_source_identity_changed");
  if ((data.conversation_id || data.id) !== request.conversationId || !data.mapping || !data.current_node || !data.mapping[data.current_node]) throw fail("saved_send_source_identity_changed");
  return data;
}
function acknowledgedMessage(data, record) {
  // The browser generates source IDs. Reconcile only one exact user child of the
  // saved pre-send head, including when a later branch is active. Never click again
  // merely because a response or process was lost.
  const matches = Object.values(data.mapping).filter(n => n?.parent === record.parentId
    && n.message?.author?.role === "user" && ['text', 'multimodal_text'].includes(n.message.content?.content_type)
    && Array.isArray(n.message.content.parts)
    && hash(n.message.content.parts.filter(p => typeof p === 'string').join("\n")) === record.textHash
    && (record.attachments || []).length === (n.message.metadata?.attachments || []).length
    && (record.attachments || []).every(a => (n.message.metadata?.attachments || []).some(b => b.name === a.name && b.size === a.size && b.mime_type === a.mimeType)));
  if (matches.length !== 1 || !UUID.test(matches[0].message.id || "")) return null;
  return matches[0].message.id;
}
function checkIdle(data) {
  const m = data.mapping[data.current_node]?.message;
  if (m && (m.status === "in_progress" || m.status === "pending" || m.metadata?.is_complete === false || m.author?.role === "user")) throw fail("saved_send_source_busy");
}

// Layout-derived innerText inserts extra blank lines between editor paragraphs.
// Read actual paragraph/line-break structure instead, preserving intentional blank
// lines and inline text. This function is also evaluated inside the saved page.
function readComposerText(editor) {
  if (!editor) return "";
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") return editor.value;
  const text = node => {
    if (node.nodeType === 3) return node.textContent || "";
    if (node.tagName === "BR") return "\n";
    const children = Array.from(node.childNodes || []);
    if (children.length === 1 && children[0].tagName === "BR") return "";
    return children.map(text).join("");
  };
  const children = Array.from(editor.childNodes || []);
  return children.map((child, index) => {
    const boundary = index > 0 && (['P', 'DIV'].includes(child.tagName) || ['P', 'DIV'].includes(children[index - 1].tagName));
    return (boundary ? "\n" : "") + text(child);
  }).join("");
}

// Chromium may turn ordinary spaces into NBSPs when editing collapsible HTML.
// Permit repairing only that directional substitution in an existing draft.
// Submission and source acknowledgement still require the requested text itself.
function repairableComposerDraft(actual, expected) {
  const wanted = [...expected];
  return actual.length === expected.length && [...actual].every((char, i) =>
    char === wanted[i] || char === "\u00a0" && wanted[i] === " ");
}

// Evaluated in Chromium, including by the renderer regression test. Preserve
// whitespace during native editing rather than normalizing the submitted text.
function insertComposerText(editor, text) {
  editor.focus();
  if (document.activeElement !== editor) return false;
  // ChatGPT's empty placeholder paragraph has its own white-space: nowrap.
  // Changing only the outer editor leaves native insertion inside that paragraph
  // collapsible. Include descendants that can contain the selection/caret.
  const styles = [editor, ...editor.querySelectorAll('*')].map(element => ({
    element, value: element.style.getPropertyValue('white-space'),
    priority: element.style.getPropertyPriority('white-space'),
  }));
  try {
    for (const {element} of styles) element.style.setProperty('white-space', 'pre-wrap', 'important');
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      editor.setSelectionRange(0, editor.value.length);
    } else {
      const selection = window.getSelection(), range = document.createRange();
      range.selectNodeContents(editor);
      selection.removeAllRanges(); selection.addRange(range);
    }
    return document.execCommand('insertText', false, text);
  } finally {
    for (const {element, value, priority} of styles) {
      if (value) element.style.setProperty('white-space', value, priority);
      else element.style.removeProperty('white-space');
    }
  }
}

class SavedSender {
  constructor({ directory, reviewHost, readHistory, verifyAccount, openConversation, familyScope, wait = delay, attempts = 20, backgroundClose = false, onState = () => {} }) {
    Object.assign(this, { directory, reviewHost, readHistory, verifyAccount, openConversation, familyScope, wait, attempts, backgroundClose, onState });
    this.busy = false;
  }
  // Trusted host use only. The production constructor supplies no reviewHost.
  async observeSeparate(text) {
    return separate(this, text, null, {read:file => readRecord(file, true), history:checkedHistory});
  }
  async sendSeparate(input) {
    const request = structuredClone(input);
    validateRequest(request);
    if (Object.keys(request).length !== 5 || typeof request.transactionId !== 'string')
      throw fail('saved_send_invalid_request');
    return separate(this, request.text, request,
      {read:file => readRecord(file, true), write:writeRecord, history:checkedHistory, identity:validateRequest});
  }
  async send(request) {
    const identity = validateRequest(request);
    if (!path.isAbsolute(this.directory)) throw fail("saved_send_unsafe_state_directory");
    if (this.busy) throw fail("saved_send_busy");
    this.busy = true;
    let ui, archived, accepted = false, notSent = false, waitingForAnswer = false;
    try {
      privateDirectory(this.directory);
      const dir = path.join(this.directory, hash(`${request.accountKey}:${request.conversationId}`));
      privateDirectory(dir);
      const file = path.join(dir, `${request.transactionId}.json`), activeFile = path.join(dir, "active.json");
      const proofFile = path.join(dir, 'prior-proof.json');
      const proof = readRecord(proofFile), active = readRecord(activeFile);
      const same = active?.transactionId === request.transactionId;
      const original = readRecord(file);
      const previous = original || (same ? active : null);
      archived = decision(dir, request.transactionId, readRecord);
      // Crash between the separate reservation and publication of B. Never
      // report a missing B as a proven refusal, or advance the old pointer.
      const checkDecision = () => {
        if ((active && !same && decision(dir, active.transactionId, readRecord)) ||
            !isDeepStrictEqual(archived, decision(dir, request.transactionId, readRecord)))
          throw fail('saved_send_uncertain');
      };
      if (!previous && !request.reconcileOnly) this.onState(request, 'preparing');
      if (same && !isDeepStrictEqual(active.family, previous.family)) throw fail('saved_send_uncertain');
      if (previous && !isDeepStrictEqual(previous.family, identity.family)) throw fail('saved_send_transaction_conflict');
      const guardFamily = () => {
        for (const row of [identity, active?.status === 'submitting' ? active : null]) {
          if (row?.family && (!families.validFamily(row.family) || this.familyScope?.(request, ui?.contents) !== row.family.scope))
            throw families.unavailable();
        }
        if (ui && (identity.family || active?.family) && (!ui.contents || ui.sameSession?.() !== true)) throw families.unavailable();
      };
      const unresolvedText = previous?.status === 'submitting' && !identity.attachments;
      const checkOwner = async () => {
        let account;
        try { account = await this.verifyAccount(); }
        catch { throw fail('saved_send_account_unavailable'); }
        if (account !== request.accountKey || (ui?.sameSession && !ui.sameSession())) {
          throw fail('saved_send_account_mismatch');
        }
      };
      const readSource = async () => {
        const envelope = await this.readHistory(request.conversationId);
        if ((proof || unresolvedText || identity.family) && envelope.version !== 1) throw fail('saved_send_source_identity_changed');
        return checkedHistory(envelope, request);
      };
      let data = await readSource();
      if (identity.family || active?.family || unresolvedText || (proof && same)) await checkOwner();
      if (previous || request.reconcileOnly || active?.status === 'submitting') guardFamily();
      const unchanged = () => {
        if (!isDeepStrictEqual(readRecord(activeFile), active) || !isDeepStrictEqual(readRecord(proofFile), proof)
            || !isDeepStrictEqual(readRecord(file), original)) throw fail('saved_send_uncertain');
      };
      unchanged();
      checkDecision();
      if (archived) {
        // A late A must independently pass the original guard. Do not set
        // B's phase, replace the active pointer or publish A as B's proof.
        requireEvidence(request.reconcileOnly === true && !identity.family && !identity.attachments &&
          previous?.textHash === identity.textHash && previous.accountKey === identity.accountKey &&
          previous.conversationId === identity.conversationId && previous.submitOutcome === 'click_returned' &&
          previous.status === 'submitting');
        let late;
        try { late = verifiedChild(data, previous, acknowledgedMessage, false); }
        catch { throw fail('saved_send_uncertain'); }
        pinMessage(dir, previous.transactionId, previous.transactionId, late.priorMessageId, readRecord);
        reserve(path.join(dir, 'late-' + previous.transactionId + '.json'),
          {revision:hash(JSON.stringify(previous)), ...late}, readRecord);
        return {version:1, status:'accepted', userMessageId:late.priorMessageId, attachmentIDs:[], replayed:true,
          clickEvidence:clickEvidence(previous)};
      }
      if (!previous && proof?.priorTransactionId === request.transactionId) throw fail('saved_send_uncertain');
      if (request.reconcileOnly && !previous) {
        // Active-first journaling rules out a click only for this exact
        // transaction. Never open a composer to check an absent receipt.
        notSent = true;
        return {version: 1, status: 'not_sent', error: 'saved_send_not_attempted'};
      }
      let completed = proof;
      const verifyPrior = () => {
        try {
          completed = revalidatePrior(this.directory, request, data, completed, readRecord, acknowledgedMessage);
        } catch { throw fail(same ? 'saved_send_uncertain' : 'saved_send_uncertain_prior'); }
      };
      if (previous && Object.keys(identity).some(k => !isDeepStrictEqual(previous[k], identity[k]))) throw fail("saved_send_transaction_conflict");
      const settle = record => {
        if (!record || (record.family === undefined ? record.version !== 1 :
            record.version !== 3 || !families.validFamily(record.family) || record.submitOutcome !== 'click_returned') || record.accountKey !== request.accountKey || record.conversationId !== request.conversationId || !HASH.test(record.transactionId || "") || !HASH.test(record.textHash || "") || !["submitting", "accepted"].includes(record.status)) throw fail("saved_send_invalid_record");
        if (record.status === "accepted") {
          if (!UUID.test(record.userMessageId || "")) throw fail("saved_send_invalid_record");
          return record;
        }
        if (record.family) throw fail('saved_send_uncertain');
        const receipt = readRecord(path.join(dir, `${record.transactionId}.json`));
        if (receipt?.status === "accepted") {
          if (!isDeepStrictEqual(receipt.family, record.family) || ["version", "accountKey", "conversationId", "transactionId", "textHash", "parentId", "attachmentHash"].some(k => receipt[k] !== record[k]) || !UUID.test(receipt.userMessageId || "")) throw fail("saved_send_invalid_record");
          requireEvidence(isDeepStrictEqual(readRecord(activeFile), record));
          writeRecord(activeFile, receipt);
          return receipt;
        }
        const id = acknowledgedMessage(data, record);
        if (!id) throw fail("saved_send_uncertain");
        // Another process can still be polling the original direct click.
        // It must win the same exclusive decision before writing acceptance.
        if (record.submitOutcome === 'click_returned' && !record.attachments) {
          requireEvidence(isDeepStrictEqual(readRecord(activeFile), record) &&
            isDeepStrictEqual(receipt, record) && readRecord(proofFile) === null);
          requireEvidence(reserve(decisionPath(dir, record.transactionId), {
            kind:'verified', revision:hash(JSON.stringify(record)), userMessageId:id
          }, readRecord));
        }
        const sourceMessage = Object.values(data.mapping).find(n => n.message?.id === id)?.message;
        record = { ...record, status: "accepted", userMessageId: id, attachmentIDs: (sourceMessage?.metadata?.attachments || []).map(a => a.id) };
        writeRecord(path.join(dir, `${record.transactionId}.json`), record);
        writeRecord(activeFile, record);
        return record;
      };
      if (previous) {
        if (unresolvedText || (proof && (same || proof.priorTransactionId === request.transactionId))) {
          // Never send a durable pending text click through loose settlement.
          // Recompute from both journals even when a prior check failed or
          // no in-memory phase or saved proof survived a restart.
          if (!same) throw fail('saved_send_uncertain');
          let verified;
          try {
            verified = proofFor(this.directory, request, data, readRecord, acknowledgedMessage,
              identity.family ? previous : undefined);
            if (verified.priorTransactionId !== request.transactionId ||
                verified.revision !== hash(JSON.stringify(previous))) throw fail('saved_send_uncertain');
            rememberProof(this.directory, verified, readRecord, writeRecord);
          } catch { throw fail('saved_send_uncertain'); }
          accepted = true;
          this.onState(request, verified.pending ? 'accepted' : 'complete');
          return {version: 1, status: 'accepted', userMessageId: verified.priorMessageId, attachmentIDs: [], replayed: true,
            ...(!identity.family ? {clickEvidence:clickEvidence(previous)} : {})};
        }
        if (!same && previous.status !== 'accepted') throw fail('saved_send_uncertain');
        const done = settle(previous);
        const evidence = acceptedEvidence(dir, done, readRecord);
        accepted = true;
        return { version: 1, status: "accepted", userMessageId: done.userMessageId, attachmentIDs: done.attachmentIDs || [], replayed: true,
          ...evidence };
      }
      // Do not let ordinary settlement choose a new ID by text or write
      // acceptance before the final source read. A different transaction
      // cannot turn a pending click into a receipt by itself.
      if (proof) verifyPrior();
      else if (active?.status === 'submitting') throw fail('saved_send_uncertain_prior');
      else if (active) settle(active);
      checkIdle(data);
      const parentId = data.current_node;
      const refuseFamily = () => {
        notSent = true;
        return {version:1, status:'not_sent', error:'saved_send_family_unavailable'};
      };
      if (identity.family) {
        try { guardFamily(); } catch { return refuseFamily(); }
      }
      ui = await this.openConversation(request.conversationId, request.text, request.attachments || []);
      if (identity.family) {
        try { guardFamily(); } catch { return refuseFamily(); }
      }
      await ui.prepare(request.text);
      let label;
      if (identity.family) {
        try {
          await checkOwner();
          guardFamily();
          label = await ui.familyMenu.select(identity.family.id, guardFamily);
          if (!label || families.familyID(label) !== identity.family.id) return refuseFamily();
        } catch { return refuseFamily(); }
      }
      data = await readSource();
      checkIdle(data);
      if (data.current_node !== parentId) throw fail("saved_send_source_changed");
      // History samples the account before fetching the conversation. The
      // owner can change during that fetch. Recheck after it finishes, then
      // compare the journals again before the synchronous submission fence.
      await checkOwner();
      if (identity.family) {
        try {
          guardFamily();
          if (await ui.verifyFamily(label, request.text) !== true) return refuseFamily();
          guardFamily();
        } catch { return refuseFamily(); }
      } else if (active?.status === 'submitting') guardFamily();
      unchanged();
      if (proof) {
        verifyPrior();
        if (proof.pending) rememberProof(this.directory, completed, readRecord, writeRecord);
        // No await between the last comparison and the durable click fence.
        // Finalize A using only its verified ID. A crash before B's complete
        // fence leaves the proof in place, blocking any changed journals.
        writeRecord(path.join(dir, active.transactionId + '.json'), {...active, status: 'accepted',
          userMessageId: proof.priorMessageId, attachmentIDs: []});
      }
      let record = { ...identity, parentId, status: "submitting", createdAt: new Date().toISOString() };
      if (identity.family && completed && active.textHash === identity.textHash)
        record.earlierBranch = completed.branch;
      // Write active first: even a crash between these two writes prevents a new
      // transaction from racing a possibly submitted one.
      writeRecord(activeFile, record);
      writeRecord(file, record);
      if (proof) fs.renameSync(proofFile, path.join(dir, 'verified-' + active.transactionId + '.json'));
      let result;
      try {
        if (identity.family || active?.status === 'submitting') guardFamily();
        result = await ui.submit(request.text, label);
      } catch { /* reconcile only a returned family click */ }
      if (result?.outcome === 'click_returned') {
        if (identity.family && (!isDeepStrictEqual(readRecord(file), record)
            || !isDeepStrictEqual(readRecord(activeFile), record) || readRecord(proofFile) !== null))
          throw fail('saved_send_uncertain');
        record = {...record, submitOutcome: 'click_returned'};
        writeRecord(file, record);
        writeRecord(activeFile, record);
      }
      if ((identity.family || active?.family && active.status === "submitting") && record.submitOutcome !== 'click_returned') throw fail('saved_send_uncertain');
      for (let attempt = 0; attempt < this.attempts; attempt++) {
        try {
          if (identity.family) {
            data = await readSource();
            await checkOwner();
            guardFamily();
            // Leave the two original click records pinned, exactly as on
            // restart. No future admission until the assistant finishes.
            const verified = proofFor(this.directory, request, data, readRecord, acknowledgedMessage, record);
            rememberProof(this.directory, verified, readRecord, writeRecord);
            waitingForAnswer = verified.pending;
            accepted = true;
            return {version:1, status:'accepted', userMessageId:verified.priorMessageId, attachmentIDs:[], replayed:false};
          }
          data = checkedHistory(await this.readHistory(request.conversationId), request);
          const done = settle(record);
          const evidence = acceptedEvidence(dir, done, readRecord);
          accepted = true;
          return { version: 1, status: "accepted", userMessageId: done.userMessageId, attachmentIDs: done.attachmentIDs || [], replayed: false,
            ...evidence };
        } catch (error) {
          if (error.code === "saved_send_account_mismatch") throw fail("saved_send_uncertain");
          if (attempt + 1 < this.attempts) await this.wait(1000);
        }
      }
      throw fail("saved_send_uncertain");
    } finally {
      const close = async () => {
        try {
          await ui?.close(running => {
            if (running) waitingForAnswer = false;
            this.onState(request, running ? 'generating' : waitingForAnswer ? 'accepted' : 'complete');
          });
        }
        finally { this.busy = false; if (!accepted && !archived) this.onState(request, notSent ? 'not_sent' : 'needs_recovery'); }
      };
      if (accepted && ui) this.onState(request, 'accepted');
      // The original receipt is durable. Return it now; keep the generation page
      // alive independently, and retain the sender lock until that page settles.
      if (accepted && ui && this.backgroundClose) void close().catch(() => this.onState(request, 'needs_recovery'));
      else await close();
    }
  }
}

async function openSavedConversation(host, id, expectedText, attachments = []) {
  const { BrowserWindow } = require("electron");
  const creating = id === 'new';
  const readingFamilies = !creating && expectedText === null;
  const url = creating ? 'https://chatgpt.com/' : `https://chatgpt.com/c/${id}`;
  const session = host.view.webContents.session;
  const win = new BrowserWindow({ show: false, width: 1000, height: 900, webPreferences: {
    session, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false,
  } });
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, target) => { if (target !== url && !(creating && /^https:\/\/chatgpt\.com\/c\/[a-f0-9-]{36}$/.test(target))) event.preventDefault(); });
  const inspect = `(() => {
    const editor = document.querySelector('#prompt-textarea');
    const stop = document.querySelector('[data-testid="stop-button"]');
    return {ready: !!editor && (editor.isContentEditable || editor.tagName === 'TEXTAREA') && !stop,
      temporary: !!document.querySelector('[data-testid="temporary-chat-indicator"], [data-testid="temporary-chat-banner"]'),
      text: ${readingFamilies} ? '' : (${readComposerText.toString()})(editor)};
  })()`;
  try {
    await contents.loadURL(url);
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (contents.getURL() !== url) throw fail("saved_send_wrong_page");
      const state = await contents.executeJavaScript(inspect);
      if (creating && state.temporary) throw fail('saved_create_temporary_mode');
      if (state.ready) {
        // A rejected pre-submit attempt can leave its exact draft in ChatGPT.
        // Reuse only that same requested text; never erase an unrelated draft.
        if (!readingFamilies && state.text.trim() && !repairableComposerDraft(state.text.trim(), expectedText.trim())) throw fail("saved_send_existing_draft");
        ready = true; break;
      }
      await delay(300);
    }
    if (!ready) throw fail("saved_send_composer_unavailable");
  } catch (error) {
    // Log structural diagnostics only: never draft text, cookies, or page HTML.
    let diagnostic = {};
    try {
      diagnostic = await contents.executeJavaScript(`(() => {
        const body = (document.body?.innerText || '').toLowerCase();
        return {urlMatches: location.href === ${JSON.stringify(url)}, readyState: document.readyState,
          composerCount: document.querySelectorAll('#prompt-textarea, [data-testid="prompt-textarea"]').length,
          editableCount: document.querySelectorAll('[contenteditable="true"],textarea').length,
          challenge: !!document.querySelector('#challenge-running, #challenge-stage') || body.includes('verify you are human'),
          loginRequired: !!document.querySelector('[data-testid="login-button"]'),
          rateLimited: body.includes('too many requests') || body.includes('rate limit')};
      })()`);
    } catch { /* renderer may be gone */ }
    host.logger?.warn('saved_send.composer_unavailable', diagnostic);
    win.destroy();
    throw fail(error.code === "saved_send_existing_draft" ? error.code : diagnostic.challenge ? 'saved_send_challenge' : diagnostic.loginRequired ? 'saved_send_login_required' : "saved_send_composer_unavailable");
  }
  // Repeat exactly the same readback in the click script after fsync.
  function familyCheck(label, text) {
    return `(() => {
      if (location.href !== ${JSON.stringify(url)} ||
          !(${families.panel.toString()})(location.href, 'verify', ${JSON.stringify(label)})) return false;
      const editor = document.querySelector('#prompt-textarea');
      const buttons = document.querySelectorAll('button[data-testid="send-button"]');
      const button = buttons[0], form = editor?.closest('form');
      return !!form && buttons.length === 1 && !button.disabled && button.getClientRects().length > 0 &&
        button.closest('form') === form && !button.closest('[inert],[aria-disabled="true"],[aria-hidden="true"]') &&
        !form.querySelector('[role="group"][aria-label]') &&
        (${readComposerText.toString()})(editor) === ${JSON.stringify(text)};
    })()`;
  }
  // Return the result of the same exact check in both the preflight and
  // click tasks. No trim, attachment, temporary chat or ambiguous button.
  function separateCheck(action, text) {
    return `(() => {
      if (location.href !== ${JSON.stringify(url)} ||
          document.querySelector('[data-testid="stop-button"], [data-testid="temporary-chat-indicator"], [data-testid="temporary-chat-banner"]'))
        return false;
      const editors = document.querySelectorAll('#prompt-textarea');
      const editor = editors[0], form = editor?.closest('form');
      if (editors.length !== 1 || !form || editor.disabled || editor.readOnly ||
          !(editor.isContentEditable || editor.tagName === 'TEXTAREA') ||
          form.querySelector('[role="group"][aria-label], [data-testid*="attachment"]') ||
          Array.from(form.querySelectorAll('input[type="file"]')).some(i => i.files?.length)) return false;
      const actual = (${readComposerText.toString()})(editor);
      if (${action === 'inspect'}) return actual === '' || actual === ${JSON.stringify(text)};
      if (${action === 'prepare'}) {
        if (actual === ${JSON.stringify(text)}) return true;
        if (actual !== '') return false;
        return (${insertComposerText.toString()})(editor, ${JSON.stringify(text)});
      }
      const buttons = document.querySelectorAll('button[data-testid="send-button"]');
      const button = buttons[0];
      if (actual !== ${JSON.stringify(text)} || buttons.length !== 1 || button.disabled ||
          button.closest('form') !== form || !button.getClientRects().length ||
          button.closest('[inert],[aria-disabled="true"],[aria-hidden="true"]')) return false;
      if (${action === 'submit'}) button.click();
      return true;
    })()`;
  }
  return {
    verifySeparate: (prepared, text) => contents.executeJavaScript(separateCheck(prepared ? 'ready' : 'inspect', text)),
    async prepareSeparate(text) {
      if (await contents.executeJavaScript(separateCheck('prepare', text)) !== true) throw fail('saved_send_draft_mismatch');
      for (let i = 0; i < 40; i++) {
        if (await contents.executeJavaScript(separateCheck('ready', text)) === true) return;
        await delay(100);
      }
      throw fail('saved_send_draft_mismatch');
    },
    async submitSeparate(text) {
      if (await contents.executeJavaScript(separateCheck('submit', text)) !== true) throw fail('saved_send_uncertain');
      return {outcome:'click_returned'};
    },
    contents, familyMenu: families.menu(contents, url),
    readFamily: () => contents.executeJavaScript('(' + families.panel.toString() + ')(...' +
      JSON.stringify([url, 'read']) + ')'),
    verifyFamily: (label, text) => contents.executeJavaScript(familyCheck(label, text)),
    sameSession: () => host.view?.webContents?.session === session && contents.session === session,
    async conversationId() { return contents.getURL().match(/^https:\/\/chatgpt\.com\/c\/([a-f0-9-]{36})$/)?.[1] || null; },
    async prepare(text) {
      if (contents.getURL() !== url) throw fail("saved_send_wrong_page");
      if (attachments.length) {
        const staged = await contents.executeJavaScript(`(() => {
          const input = document.querySelector('input[data-testid="upload-photos-input"]');
          if (!input || document.querySelector('form [role="group"][aria-label]')) return false;
          const transfer = new DataTransfer();
          for (const a of ${JSON.stringify(attachments)}) {
            const raw = atob(a.data), bytes = new Uint8Array(raw.length);
            for (let i=0;i<raw.length;i++) bytes[i] = raw.charCodeAt(i);
            transfer.items.add(new File([bytes], a.name, {type:a.mimeType}));
          }
          input.files = transfer.files; input.dispatchEvent(new Event('change', {bubbles:true})); return true;
        })()`);
        if (!staged) throw fail('saved_send_attachment_upload_failed');
        let ready = false;
        for (let i=0;i<120;i++) {
          ready = await contents.executeJavaScript(`(() => {
            const names = ${JSON.stringify(attachments.map(a => a.name))};
            const groups = Array.from(document.querySelectorAll('form [role="group"]')).map(e=>e.getAttribute('aria-label'));
            const button = document.querySelector('button[data-testid="send-button"]');
            return names.every(name=>groups.includes(name)) && !!button && !button.disabled;
          })()`);
          if (ready) break; await delay(500);
        }
        if (!ready) throw fail('saved_send_attachment_upload_failed');
      }
      const initial = await contents.executeJavaScript(inspect);
      if (initial.ready && initial.text.trim() === text.trim()) return;
      if (initial.text.trim() && !repairableComposerDraft(initial.text.trim(), text.trim())) throw fail("saved_send_existing_draft");
      // Match the main adapter's plain-text editing command. insertText is treated
      // as typing by Lexical and can activate Markdown shortcuts or alter newlines.
      const inserted = await contents.executeJavaScript(`(() => {
        const editor = document.querySelector('#prompt-textarea');
        return (${insertComposerText.toString()})(editor, ${JSON.stringify(text)});
      })()`);
      if (!inserted) throw fail("saved_send_draft_mismatch");
      for (let i = 0; i < 40; i++) {
        const state = await contents.executeJavaScript(inspect);
        if (state.ready && state.text.trim() === text.trim()) return;
        await delay(100);
      }
      throw fail("saved_send_draft_mismatch");
    },
    async submit(text, label) {
      const result = await contents.executeJavaScript(`(() => {
        if (location.href !== ${JSON.stringify(url)}) return false;
        const editor = document.querySelector('#prompt-textarea');
        const button = document.querySelector('button[data-testid="send-button"]');
        if (!editor || (${readComposerText.toString()})(editor).trim() !== ${JSON.stringify(text.trim())} || !button || button.disabled) return false;
        if (!${label === undefined ? 'true' : familyCheck(label, text)}) return false;
        button.click(); return true;
      })()`);
      if (result !== true) throw fail("saved_send_submit_unavailable");
      return {outcome: 'click_returned'};
    },
    async close(onGeneration = () => {}) {
      if (readingFamilies) {
        if (!win.isDestroyed()) win.destroy();
        return;
      }
      // Keep the page alive while ChatGPT streams. The user-message receipt is
      // already durable, so even a timeout here must never trigger another click.
      try {
        let completed = false;
        for (let i = 0; i < 300 && !win.isDestroyed(); i++) {
          const running = await contents.executeJavaScript(`!!document.querySelector('[data-testid="stop-button"]')`);
          onGeneration(running);
          if (!running) {completed=true;break;}
          await delay(2000);
        }
        if(!completed) throw fail('saved_send_generation_unobserved');
      } finally { if (!win.isDestroyed()) win.destroy(); }
    },
  };
}

let sender, senderHost;
const sendStates = new Map();
function recordSendState(request, phase) {
  sendStates.set(`${request.accountKey}:${request.conversationId}`, {version: 1, phase, updatedAt: Date.now()});
  for (const [key, value] of sendStates) if (!value.priorRevision && Date.now() - value.updatedAt > 10 * 60 * 1000) sendStates.delete(key);
}
async function checkEarlierSend(host, request) {
  const root = process.env.CODEX_WEB_GPT_SAVED_SEND_DIR;
  const key = request.accountKey + ':' + request.conversationId;
  const state = sendStates.get(key);
  const current = () => !sender?.busy && sendStates.get(key) === state && host.browserInteractionMode() === 'automatic'
    && (!state || ['needs_recovery', 'not_sent'].includes(state.phase))
    && (request.action === 'identify_prior' || (state?.priorRevision && state.priorRevision === request.revision))
    && process.env.CODEX_WEB_GPT_SAVED_SEND_DIR === root && process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED === '1';
  try {
    return await host.withManualOperation('saved receipt check', async () => {
      try {
        const result = await require('./prior-receipt.cjs').checkPrior(request, {
          root, readRecord, writeRecord, acknowledgedMessage, current, familyScope: target => families.scopeFor(host, target),
          verifyAccount: () => readSavedAccount(host),
          readHistory: id => readSavedHistory(host, {operation: 'conversation', id}),
        });
        if (!current()) throw fail('saved_prior_unconfirmed');
        // Do not let expiry of a newer refusal imply that a pinned click
        // settled. Only a positive check can publish completion here.
        if (result.priorMessageId) recordSendState(request, 'complete');
        else sendStates.set(key, {version: 1, phase: 'needs_recovery', updatedAt: Date.now(), priorRevision: result.revision});
        return result;
      } catch {
        throw fail('saved_prior_unconfirmed');
      }
    });
  } catch {
    throw fail('saved_prior_unconfirmed');
  }
}

function savedSendStatus(host, request) {
  if (host.profile !== 'development' || process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED !== '1') throw fail('saved_send_disabled');
  if (request?.action === 'identify_prior' || request?.action === 'verify_prior') return checkEarlierSend(host, request);
  if (!request || !HASH.test(request.accountKey || '') || !UUID.test(request.conversationId || '') || Object.keys(request).some(k => !['accountKey', 'conversationId'].includes(k))) throw fail('saved_send_invalid_request');
  const state = sendStates.get(`${request.accountKey}:${request.conversationId}`);
  if (state?.priorRevision) return {version: 1, phase: state.phase, updatedAt: state.updatedAt};
  return state && Date.now() - state.updatedAt < 300000 ? state : {version: 1, phase: 'idle', updatedAt: Date.now()};
}
async function savedFamilies(host, target) {
  if (host.profile !== 'development' || process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED !== '1' ||
      !process.env.CODEX_WEB_GPT_SAVED_SEND_DIR || host.browserInteractionMode() !== 'automatic' ||
      !target || Object.keys(target).length !== 2 || typeof target.conversationId !== 'string' ||
      !UUID.test(target.conversationId) || typeof target.accountKey !== 'string' || !HASH.test(target.accountKey))
    throw families.unavailable();
  try {
    return await host.withManualOperation('saved family discovery', async () => {
      const scope = families.scopeFor(host, target);
      const read = async () => {
        const result = await readSavedHistory(host, {operation:'conversation', id:target.conversationId});
        const data = checkedHistory(result, target);
        if ((data.id !== undefined && data.id !== target.conversationId) ||
            result.version !== 1 || await readSavedAccount(host) !== target.accountKey) throw families.unavailable();
        checkIdle(data);
        return data.current_node;
      };
      const parent = await read();
      if (scope !== families.scopeFor(host, target)) throw families.unavailable();
      const ui = await openSavedConversation(host, target.conversationId, null);
      try {
        const guard = () => {
          if (!ui.sameSession() || families.scopeFor(host, target, ui.contents) !== scope) throw families.unavailable();
        };
        const {checked, choices} = await ui.familyMenu.inspect(guard);
        if (parent !== await read()) throw families.unavailable();
        const latest = await ui.readFamily();
        if (latest?.checked !== checked || JSON.stringify(latest.choices) !== JSON.stringify(choices))
          throw families.unavailable();
        guard();
        return {version:1, proofVersion:1, ...target, scope, checked, choices};
      } finally { await ui.close(); }
    });
  } catch { throw families.unavailable(); }
}

async function sendSavedConversation(host, request) {
  if (host.profile !== "development" || process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED !== "1" || !process.env.CODEX_WEB_GPT_SAVED_SEND_DIR || host.browserInteractionMode() !== "automatic") throw fail("saved_send_disabled");
  validateRequest(request);
  if (sender && (senderHost !== host || sender.directory !== process.env.CODEX_WEB_GPT_SAVED_SEND_DIR))
    throw fail('saved_send_disabled');
  senderHost = host;
  sender ??= new SavedSender({ directory: process.env.CODEX_WEB_GPT_SAVED_SEND_DIR,
    backgroundClose: true, onState: recordSendState,
    familyScope: (target, contents) => families.scopeFor(host, target, contents),
    verifyAccount: () => readSavedAccount(host),
    readHistory: id => readSavedHistory(host, { operation: "conversation", id }),
    openConversation: (id, text, attachments) => openSavedConversation(host, id, text, attachments) });
  try {
    const result = await host.withManualOperation("saved conversation send", () => sender.send(request));
    return {...result, ...(request.family ? {family:request.family} : {}), accountKey: request.accountKey, conversationId: request.conversationId, transactionId: request.transactionId};
  } catch (e) {
    if (e?.code === 'saved_send_uncertain_prior') return {version: 1, status: 'uncertain', error: e.code};
    throw fail(/^saved_send_[a-z_]+$/.test(e?.code || "") ? e.code : "saved_send_failed");
  }
}

module.exports = { savedFamilies, SavedSender, validateRequest, acknowledgedMessage, sendSavedConversation, savedSendStatus, readComposerText, repairableComposerDraft, insertComposerText,
  openSavedConversation, privateDirectory, readRecord, writeRecord, recordSendState };
