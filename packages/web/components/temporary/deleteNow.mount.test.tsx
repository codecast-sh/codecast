// The pill's Delete now when the server does not answer or the connection is down: the pill hands its window's connection to the press,
// and a press with no answer for as long as the server could take it says so in one line and leaves the session where it is.
// Run: cd packages/web && bun test --isolate components/temporary/deleteNow.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { toast } from "sonner";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/settings/profile", pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, HTMLInputElement: w.HTMLInputElement, HTMLTextAreaElement: w.HTMLTextAreaElement, Element: w.Element, Node: w.Node,
  Event: w.Event, KeyboardEvent: w.KeyboardEvent, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
  DocumentFragment: w.DocumentFragment, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter,
  sessionStorage: w.sessionStorage, localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
});

const { forgetPresses } = await import("../../store/temporaryDelete");
const { useInboxStore } = await import("../../store/inboxStore");
const { declareViewNav } = await import("../../store/viewNav");
const { registerReviewWindow } = await import("../../store/temporaryReview");
const { makeAppDispatch } = await import("../../lib/hostedKick");
const { TemporaryPill } = await import("./TemporaryPill");
const { useRecentlyExpired, useTemporaryComposerWords, useTemporaryMark } = await import("../../hooks/useTemporarySessions");
const { createRoot } = await import("react-dom/client");

// The focus code of a closed menu or dialog hands focus back from a timer, after the unmount: the window must still be there when it
// fires, or the file ends with unhandled errors (exit 1 when it runs alone).
afterAll(async () => { await new Promise((r) => setTimeout(r, 50)); closeDomWindow(dom); restoreGlobals(); });

const ID = "k17temporaryconversationid000000";
const st = () => useInboxStore.getState();
const owner = {};
const toasts: Array<{ text: string; description?: string }> = [];
const said: Array<{ text: string; action?: string }> = [];
let calls: string[];
let answers: Array<(v: unknown) => void>;
let off: Array<() => void>;
let realError: typeof toast.error;
let realSuccess: typeof toast.success;

const showing = (connected: () => boolean) => registerReviewWindow(ID, { read: async () => ({ page: [], has_more_above: false, message_count: 4, transcript_revision: 0, tail_signature: "4.sig" }) as any, shown: () => [], put: () => {}, connected });
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const flush = () => act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
const body = (sel: string) => document.body.querySelector(sel) as HTMLElement | null;
const item = (text: string) => [...document.body.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent === text) as HTMLElement | undefined;
const rows = (id: string, title: string) => ({ _id: id, session_id: id, title, agent_type: "claude_code", updated_at: Date.now() - 60_000, message_count: 4, is_idle: true });

beforeEach(() => {
  forgetPresses(); toasts.length = 0; said.length = 0; calls = []; answers = []; off = [];
  realError = toast.error; realSuccess = toast.success;
  (toast as any).error = (text: string, opts?: { description?: string }) => { toasts.push({ text, description: opts?.description }); return "id"; };
  (toast as any).success = (text: string, opts?: { action?: { label: string } }) => { said.push({ text, action: opts?.action?.label }); return "id"; };
  useInboxStore.setState({
    temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() - 30_000 } }, temporarySettings: { idle_ms: 3_600_000, default_idle_ms: 3_600_000 }, pending: {},
    sessions: { [ID]: rows(ID, "Rename photos"), other: rows("other", "Elsewhere") }, conversations: { [ID]: { _id: ID }, other: { _id: "other" } }, clientState: { ui: { locale: "en" } },
  } as any);
  declareViewNav("gesture");
  useInboxStore.setState({ currentSessionId: ID } as any);
  st()._setDispatch(makeAppDispatch((args: any) => { calls.push(args.action); return new Promise((r) => { answers.push(r); }); }, async () => {}), { owner });
});
afterEach(() => { (toast as any).error = realError; (toast as any).success = realSuccess; st()._clearDispatch(owner); for (const f of off) f(); });

async function mount(el: any) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(el));
  return { q: (sel: string) => container.querySelector(sel) as HTMLElement | null, unmount: async () => { await act(async () => { root.unmount(); await new Promise((r) => setTimeout(r, 20)); }); container.remove(); } };
}
/** The pill's menu, Delete now, and the dialog it opens. */
async function openDialog(m: Awaited<ReturnType<typeof mount>>) {
  await act(async () => { m.q("[data-temporary-pill]")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await act(async () => item("Delete now")!.click());
  await tick();
}

describe("Delete now from the pill", () => {
  test("a press the connection cannot carry is refused with the connection's words, and nothing is sent", async () => {
    let up = true;
    off.push(showing(() => up));
    const m = await mount(<TemporaryPill conversationId={ID} title="Rename photos" messages={4} />);
    await openDialog(m);
    // The connection drops while the dialog is open: the pill's press asks its window.
    up = false;
    await act(async () => body("[data-switch-confirm]")!.click());
    await tick();
    expect(calls).toEqual([]);
    expect(toasts).toEqual([{ text: "Not deleted: Rename photos", description: "Delete now needs a connection" }]);
    expect(st().temporarySessions[ID].phase).toBe("active");
    await m.unmount();
  });

  test("an answer that never comes ends the wait with one line that says so, and the answer that comes later is told with Undo", async () => {
    off.push(showing(() => true));
    // What the other surfaces read while the press has no answer: the message box, the list of what expired, the marker's own line.
    let words: string | null | undefined; let listed: string[] = []; let line: string | null | undefined;
    const Probe = () => { words = useTemporaryComposerWords(ID); listed = useRecentlyExpired().map((r) => r._id); line = useTemporaryMark(ID)?.line; return null; };
    const m = await mount(<><TemporaryPill conversationId={ID} title="Rename photos" messages={4} /><Probe /></>);
    await openDialog(m);
    jest.useFakeTimers();
    try {
      await act(async () => body("[data-switch-confirm]")!.click());
      await flush();
      expect((m.q("[data-temporary-pill]") as HTMLButtonElement).textContent).toBe("Deleting…");
      await act(async () => { jest.advanceTimersByTime(35_001); });
      await flush();
    } finally { jest.useRealTimers(); }
    expect(toasts).toEqual([{ text: "No answer yet. The session is deleted only if the request got through", description: undefined }]);
    // Nothing was refused, so nothing is taken back: the session is where it was.
    expect(st().currentSessionId).toBe(ID);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    // The one state: the same neutral "Deleting…" as while it waited. No countdown, no "Deleted in", nothing in Recently expired, no
    // "sending brings it back".
    const pill = m.q("[data-temporary-pill]") as HTMLButtonElement;
    expect(pill.textContent).toBe("Deleting…");
    expect(pill.disabled).toBe(true);
    expect(pill.getAttribute("title")).toBeNull();
    expect(line).toBeNull();
    expect(words).toBeNull();
    expect(listed).toEqual([]);
    await act(async () => { answers.shift()!({ status: "expired", rev: 2 }); await new Promise((r) => setTimeout(r, 20)); });
    expect(said).toEqual([{ text: "Deleted: Rename photos", action: "Undo" }]);
    expect(st().currentSessionId).not.toBe(ID);
    await m.unmount();
  });

  test("a refusal that comes after the wait ended gives the pill its clock back, with the session's name on the line", async () => {
    off.push(showing(() => true));
    const m = await mount(<TemporaryPill conversationId={ID} title="Rename photos" messages={4} />);
    await openDialog(m);
    jest.useFakeTimers();
    try {
      await act(async () => body("[data-switch-confirm]")!.click());
      await flush();
      await act(async () => { jest.advanceTimersByTime(35_001); });
      await flush();
    } finally { jest.useRealTimers(); }
    toasts.length = 0;
    await act(async () => { answers.shift()!({ status: "busy" }); await new Promise((r) => setTimeout(r, 20)); });
    expect(toasts).toEqual([{ text: "Not deleted: Rename photos", description: "This session's agent is still running, so it cannot be deleted yet" }]);
    const pill = m.q("[data-temporary-pill]") as HTMLButtonElement;
    expect(pill.textContent).not.toBe("Deleting…");
    expect(pill.disabled).toBe(false);
    expect(st().temporarySessions[ID].phase).toBe("active");
    await m.unmount();
  });
});

describe("the pill while Delete now reads the end of the session", () => {
  // The read takes up to six seconds, and nothing showed meanwhile. The pill itself is busy: disabled, its own spinner in the icon's place,
  // the words it had, announced to a screen reader, and a second press does nothing.
  test("is disabled and busy with the words it had, asks once however often it is pressed, and is back when the read comes", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let reads = 0;
    off.push(registerReviewWindow(ID, { read: async () => { reads++; await hold; return { page: [], has_more_above: false, message_count: 4, transcript_revision: 0, tail_signature: "4.sig" } as any; }, shown: () => [], put: () => {} }));
    const m = await mount(<TemporaryPill conversationId={ID} title="Rename photos" messages={4} />);
    const pill = () => m.q("[data-temporary-pill]") as HTMLButtonElement;
    const words = pill().textContent;
    await act(async () => { pill().dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await act(async () => item("Delete now")!.click());
    expect(pill().disabled).toBe(true);
    expect(pill().getAttribute("aria-busy")).toBe("true");
    expect(pill().textContent).toBe(words);
    expect(m.q("[data-temporary-reviewing]")).not.toBeNull();
    await act(async () => { pill().click(); pill().dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(reads).toBe(1);
    await act(async () => { release(); });
    await tick();
    expect(reads).toBe(1);
    expect(pill().disabled).toBe(false);
    expect(pill().getAttribute("aria-busy")).toBe("false");
    expect(m.q("[data-temporary-reviewing]")).toBeNull();
    await m.unmount();
  });
});
