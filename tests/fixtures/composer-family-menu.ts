// Passive observation of the already-open *family* panel. Keep this in
// fixtures until saved-chat identity, permission and setting scope can be
// verified. Row labels are observations, never model IDs or send authority.
export function observeFamilyPanel(composer: HTMLElement): {
  labels: string[];
  checkedLabel: string;
} | null {
  const doc = composer.ownerDocument;
  const form = composer.closest("form");
  if (!form || !composer.isConnected || !composer.getClientRects().length) return null;

  const triggers = Array.from(form.querySelectorAll<HTMLButtonElement>(
    'button[aria-label="Select ChatGPT model"][aria-haspopup="menu"]',
  )).filter(button => button.getClientRects().length);
  const trigger = triggers[0];
  if (triggers.length !== 1 || trigger.disabled || trigger.getAttribute("aria-expanded") !== "true"
    || trigger.closest('[inert],[aria-disabled="true"],[aria-hidden="true"]')) return null;
  const id = trigger.getAttribute("aria-controls");
  if (!id || /\s/.test(id)) return null;
  const owned = doc.querySelectorAll(`[id=${JSON.stringify(id)}]`);
  const menu = owned[0];
  if (owned.length !== 1 || menu.getAttribute("role") !== "menu" || !menu.getClientRects().length) return null;

  // The slider panel also contains laid-out, checked radio rows behind a
  // clip. Reading their text before verifying the active panel is unsafe.
  function exposed(element: Element): boolean {
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return !!hit && element.contains(hit);
  }
  const header = menu.querySelectorAll('[role="menuitem"][aria-label="Select model"]');
  const power = menu.querySelectorAll('[role="menuitem"][aria-label="Power"]');
  if (header.length !== 1 || power.length !== 1 || exposed(header[0]) || exposed(power[0])) return null;
  const rows = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
  if (!rows.length || rows.length > 32) return null;

  const labels = new Set<string>();
  let checkedLabel: string | null = null;
  for (const row of rows) {
    if (row.closest('[role="menu"]') !== menu || !exposed(row)
      || row.closest('[inert],[disabled],[aria-hidden="true"],[aria-disabled="true"]')) return null;
    const checked = row.getAttribute("aria-checked");
    if (checked !== "true" && checked !== "false") return null;
    const label = row.innerText.trim();
    if (!label || label.length > 80 || /[\p{C}\p{Zl}\p{Zp}]/u.test(label) || labels.has(label)) return null;
    labels.add(label);
    if (checked === "true") {
      if (checkedLabel !== null) return null;
      checkedLabel = label;
    }
  }
  return checkedLabel === null ? null : { labels: [...labels], checkedLabel };
}
