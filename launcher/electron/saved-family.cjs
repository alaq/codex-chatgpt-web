// Visible saved-composer controls only. A signed-in user hash alone cannot
// identify a workspace. The launcher must independently attest the current
// grant, including the exact dedicated document when supplied.
const {createHash} = require('node:crypto');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
function unavailable() {
  return Object.assign(new Error('saved_send_family_unavailable'), {code:'saved_send_family_unavailable'});
}
function validFamily(value) {
  return !!value && Object.keys(value).length === 3 && value.proofVersion === 1 && hex(value.id) && hex(value.scope);
}
function scopeFor(host, {accountKey, conversationId}, contents) {
  if (host.profile !== 'development' || host.browserInteractionMode() !== 'automatic' ||
      process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED !== '1') throw unavailable();
  const proof = host.savedFamilyBinding?.({accountKey, conversationId}, contents);
  if (!proof || proof.accountKey !== accountKey || proof.conversationId !== conversationId ||
      !hex(proof.workspaceKey) || !hex(proof.grantKey) || proof.authorized !== true ||
      (contents && (proof.document !== contents || proof.dedicatedSaved !== true))) throw unavailable();
  return digest(['saved-family-v1', accountKey, conversationId, proof.workspaceKey, proof.grantKey]);
}
const familyID = label => digest(['family-radio-v1', label]);

// Runs in the renderer. The underlying summary panel may have laid-out
// radio rows even when clipped. Verify hit testing and unique ownership.
function panel(url, action, desired) {
  const one = (root, selector) => {
    const rows = root.querySelectorAll(selector);
    return rows.length === 1 ? rows[0] : null;
  };
  const enabled = e => e && !e.disabled &&
    !e.closest('[disabled],[inert],[aria-disabled="true"],[aria-hidden="true"],[data-disabled]');
  const exposed = e => {
    const b = e.getBoundingClientRect();
    const hit = b.width > 0 && b.height > 0 && document.elementFromPoint(b.left+b.width/2, b.top+b.height/2);
    return !!hit && e.contains(hit);
  };
  if (location.href !== url || document.querySelector('[data-testid="stop-button"],[data-testid="temporary-chat-indicator"],[data-testid="temporary-chat-banner"]')) return null;
  const editor = one(document, '#prompt-textarea');
  const form = editor?.closest('form');
  if (!form || !editor.getClientRects().length) return null;
  const trigger = one(form, 'button[aria-label="Select ChatGPT model"][aria-haspopup="menu"]');
  if (!enabled(trigger) || trigger.type !== 'button') return null;
  const expanded = trigger.getAttribute('aria-expanded');
  if (action === 'open') {
    if (expanded !== 'false' || !exposed(trigger)) return null;
    trigger.click();
    return true;
  }
  if (action === 'closed') return expanded === 'false' && exposed(trigger);
  const id = trigger.getAttribute('aria-controls');
  if (expanded !== 'true' || !id || /\s/.test(id)) return null;
  const menu = one(document, '[id=' + JSON.stringify(id) + ']');
  if (!menu || menu.getAttribute('role') !== 'menu' || !menu.getClientRects().length) return null;
  const header = one(menu, '[role="menuitem"][aria-label="Select model"]');
  const power = one(menu, '[role="menuitem"][aria-label="Power"]');
  if (!header || !power) return null;
  if (action === 'families') {
    if (header.type === 'submit' || !enabled(header) || !exposed(header)) return null;
    header.click();
    return true;
  }
  if (exposed(header) || exposed(power)) return null;
  const rows = Array.from(menu.querySelectorAll('[role="menuitemradio"]'));
  if (!rows.length || rows.length > 32) return null;
  const seen = new Set(), choices = [];
  let checked = null, target;
  for (const row of rows) {
    if (row.closest('[role="menu"]') !== menu || row.hasAttribute('aria-haspopup')) return null;
    const label = row.innerText.trim();
    const state = row.getAttribute('aria-checked');
    if (!label || label.length > 80 || /[\p{C}\p{Zl}\p{Zp}]/u.test(label) ||
        seen.has(label) || !['true','false'].includes(state)) return null;
    seen.add(label);
    if (!enabled(row)) {
      if (state === 'true') return null;
      continue;
    }
    if (!exposed(row)) return null;
    choices.push(label);
    if (state === 'true') {
      if (checked !== null) return null;
      checked = label;
    }
    if (desired === label) target = row;
  }
  if (!checked) return null;
  if (action === 'select') {
    if (!target || target.type === 'submit' || checked === desired) return null;
    target.click();
    return true;
  }
  if (action === 'verify') return checked === desired;
  return {choices, checked};
}

function menu(contents, url) {
  async function step(action, guard, label) {
    for (let n = 0; n < 16; n++) {
      guard();
      if (contents.getURL() !== url) throw unavailable();
      const result = await contents.executeJavaScript('(' + panel.toString() + ')(...' +
        JSON.stringify([url,action,label]) + ')');
      guard();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    throw unavailable();
  }
  async function inspect(guard) {
    await step('open', guard);
    await step('families', guard);
    return step('read', guard);
  }
  async function select(id, guard) {
    const first = await inspect(guard);
    const label = first.choices.find(s => familyID(s) === id);
    if (!label) throw unavailable();
    if (first.checked !== label) {
      await step('select', guard, label);
      await step('closed', guard);
      const reopened = await inspect(guard);
      if (reopened.checked !== label) throw unavailable();
    }
    await step('verify', guard, label);
    return label;
  }
  return {inspect, select};
}
module.exports = {scopeFor, validFamily, familyID, unavailable, panel, menu};
