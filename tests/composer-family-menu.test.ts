import { expect, test } from "bun:test";
import { observeFamilyPanel } from "./fixtures/composer-family-menu";

// Synthetic labels only. As in the observed two-panel menu, both panels
// have layout boxes at once, but only the foreground one can be hit.
function panel() {
  const { createDocument } = require("@mixmark-io/domino") as { createDocument(html: string): Document };
  const doc = createDocument(`<form>
    <div contenteditable="true"></div>
    <button aria-label="Select ChatGPT model" aria-haspopup="menu" aria-expanded="true"
      aria-controls="owned">Fixture B High</button>
  </form>
  <div id="owned" role="menu">
    <div role="menuitem" aria-label="Select model">Fixture B High</div>
    <div role="menuitem" aria-label="Power"></div>
    <div role="menuitemradio" aria-checked="true">Default</div>
    <div role="menuitemradio" aria-checked="false">Fixture B</div>
    <div role="menuitem" aria-haspopup="menu">Older models</div>
  </div>
  <div role="menu"><div role="menuitemradio" aria-checked="true">Unrelated</div></div>`);
  const composer = doc.querySelector<HTMLElement>("[contenteditable]")!;
  const trigger = doc.querySelector("button")!;
  const menu = doc.getElementById("owned")!;
  const rows = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
  const elements = Array.from(doc.querySelectorAll("*"));
  const front = new Set<Element>(rows);
  elements.forEach((element, index) => {
    Object.defineProperties(element, {
      getClientRects: { value: () => [{}] },
      getBoundingClientRect: { value: () => ({ left: index * 10, top: 0, width: 10, height: 10 }) },
    });
  });
  doc.elementFromPoint = x => {
    const element = elements[Math.floor(x / 10)];
    return front.has(element) ? element : null;
  };
  return { doc, composer, menu, trigger, rows, front, read: () => observeFamilyPanel(composer) };
}

test("family readback follows the checked radio, independently of the composer summary", () => {
  const f = panel();
  const before = f.doc.body.innerHTML;
  expect(f.read()).toEqual({ labels: ["Default", "Fixture B"], checkedLabel: "Default" });
  expect(f.doc.body.innerHTML).toBe(before);
  f.rows[0].setAttribute("aria-checked", "false");
  f.rows[1].setAttribute("aria-checked", "true");
  expect(f.read()?.checkedLabel).toBe("Fixture B");
});

test("laid-out rows behind the power panel cannot establish a family", () => {
  const f = panel();
  f.front.clear();
  f.front.add(f.menu.querySelector('[aria-label="Select model"]')!);
  Object.defineProperty(f.rows[0], "innerText", { get() { throw new Error("read a clipped label"); } });
  expect(f.read()).toBeNull();
  f.front.clear();
  expect(f.read()).toBeNull();
});

type Panel = ReturnType<typeof panel>;
const invalid: Record<string, (f: Panel) => void> = {
  closed: f => f.trigger.setAttribute("aria-expanded", "false"),
  unlinked: f => f.trigger.removeAttribute("aria-controls"),
  ambiguous: f => f.menu.parentNode!.appendChild(f.menu.cloneNode(true)),
  detached: f => f.composer.remove(),
  "disabled trigger": f => { f.trigger.disabled = true; },
  "second trigger": f => {
    const duplicate = f.trigger.cloneNode(true);
    Object.defineProperty(duplicate, "getClientRects", { value: () => [{}] });
    f.trigger.parentNode!.appendChild(duplicate);
  },
  "obscured row": f => f.front.delete(f.rows[1]),
  "both panels exposed": f => f.front.add(f.menu.querySelector('[aria-label="Power"]')!),
  "different menu": f => f.trigger.setAttribute("aria-controls", "missing"),
  "disabled menu": f => f.menu.setAttribute("aria-disabled", "true"),
  "disabled row": f => f.rows[1].setAttribute("aria-disabled", "true"),
  "missing state": f => f.rows[0].removeAttribute("aria-checked"),
  "no selection": f => f.rows[0].setAttribute("aria-checked", "false"),
  "two selections": f => f.rows[1].setAttribute("aria-checked", "true"),
  "duplicate labels": f => { f.rows[1].textContent = f.rows[0].textContent; },
  "ambiguous text": f => { f.rows[1].textContent = "Fixture\u202eB"; },
};
for (const [name, mutate] of Object.entries(invalid)) {
  test("no family evidence with " + name, () => {
    const f = panel();
    mutate(f);
    expect(f.read()).toBeNull();
  });
}
