// ct-102925: a quote's row in the composer's tray looks like the control for
// that quote, so it must be one. From the row a person can open the quote's
// note, change it and save it into the batch the next send carries, without
// leaving the tray; jumping to the passage stays, as a labelled action of its
// own; and a host that cannot jump still offers the edit.
// Run through components/__tests__/reviewBarQuoteEdit.mount.test.ts.
import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { useInboxStore } from "../../../store/inboxStore";
import { PendingBatchRows, ReviewBar } from "../../ReviewBar";
import { ReviewComposerContext } from "../../reviewContext";
import type { PendingComment } from "../../../lib/quoteFormat";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver, ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
afterAll(() => { dom.window.close(); restore(); });

const quote = (id: string, body: string): PendingComment => ({ id, messageId: "m1", blockIndex: 1, quote: "I can run that next if you want.", body, createdAt: 1 });
const label = (b: Element) => `${b.getAttribute("aria-label") ?? ""} ${b.getAttribute("title") ?? ""}`;
const buttons = (row: Element) => Array.from(row.querySelectorAll<HTMLButtonElement>("button"));
/** The row's control that edits the note: named for editing, never the x. */
const editControl = (row: Element) => buttons(row).find((b) => /edit|note/i.test(label(b)) && !/remove/i.test(label(b)));
const field = (row: Element) => row.querySelector<HTMLTextAreaElement | HTMLInputElement>("textarea, input[type=text], input:not([type])");

/** Type into a React-controlled field the way a browser does. */
function typeInto(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

/** Save the edit: the row's Save/Done control if it has one, else Enter in the field. */
async function save(row: Element, el: HTMLTextAreaElement | HTMLInputElement) {
  const btn = buttons(row).find((b) => /save|done/i.test(`${label(b)} ${b.textContent ?? ""}`));
  if (btn) return act(() => btn.click());
  await act(() => { el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })); });
}

test("a quote's row edits its note, and still jumps to the passage", async () => {
  useInboxStore.setState({ reviewComments: { c1: [quote("q1", "yea sure")] } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const jumps: string[] = [];
  try {
    await act(() => root.render(<ReviewComposerContext.Provider value={{ quote() {}, submit() {}, jumpToComment: (c) => jumps.push(c.id) }}><ReviewBar conversationId="c1" /></ReviewComposerContext.Provider>));
    const row = host.querySelector<HTMLElement>(".cc-review-tray-item")!;
    const edit = editControl(row);
    expect(edit, `the quote's row offers no control to edit its note; its controls are: ${buttons(row).map((b) => JSON.stringify(label(b).trim())).join(", ")}`).toBeDefined();
    expect(edit!.disabled).toBe(false);
    await act(() => edit!.click());
    const el = field(host.querySelector(".cc-review-tray-item")!);
    expect(el, "editing a quote's note from its row opens no field").not.toBeNull();
    expect(el!.value).toBe("yea sure");
    await act(() => typeInto(el!, "yea sure, run it on staging first"));
    await save(host.querySelector(".cc-review-tray-item")!, el!);
    expect(useInboxStore.getState().reviewComments.c1!.map((c) => c.body)).toEqual(["yea sure, run it on staging first"]);
    expect(host.querySelector(".cc-review-tray-item")!.textContent).toContain("yea sure, run it on staging first");
    // Jumping stays, as an action named for what it does.
    const jump = buttons(host.querySelector(".cc-review-tray-item")!).find((b) => /jump|show|passage/i.test(label(b)));
    expect(jump, "the row lost its jump to the passage").toBeDefined();
    await act(() => jump!.click());
    expect(jumps).toEqual(["q1"]);
  } finally { await act(() => root.unmount()); host.remove(); }
}, 60_000);

test("a host that cannot jump still lets the row edit the note", async () => {
  useInboxStore.setState({ reviewComments: { c2: [quote("q2", "")] } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(() => root.render(<PendingBatchRows batchKey="c2" />));
    const row = host.querySelector<HTMLElement>(".cc-review-tray-item")!;
    const edit = editControl(row);
    expect(edit, "without a jump the quote's row is a dead, disabled button").toBeDefined();
    expect(edit!.disabled).toBe(false);
  } finally { await act(() => root.unmount()); host.remove(); }
}, 60_000);
