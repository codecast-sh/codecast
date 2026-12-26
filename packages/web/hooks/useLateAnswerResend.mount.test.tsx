// "Send again" on a late answer's row: once per row, whoever looks and however
// often the row mounts, and only for someone who may command the session.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/", pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({ window: w, document: w.document, navigator: w.navigator, localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node });
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../store/inboxStore");
const { useLateAnswerResend } = await import("./useLateAnswerResend");

const before = useInboxStore.getState();
const sends: unknown[][] = [];
beforeEach(() => {
  sends.length = 0;
  useInboxStore.setState({
    currentUser: { _id: "me" }, conversations: {}, sessions: { c1: { _id: "c1", user_id: "me", message_count: 3 } }, messages: {}, pendingMessages: {},
    sendMessage: (...args: unknown[]) => { sends.push(args); },
  } as any);
});
afterAll(() => useInboxStore.setState(before, true));

type Row = ReturnType<typeof useLateAnswerResend>;
async function row(check: (row: () => Row) => Promise<void>, notes = "Split step 2.") {
  let now!: Row;
  function Probe() { now = useLateAnswerResend(notes, "c1", 1234); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(<Probe />); });
  await check(() => now);
  await act(async () => { root.unmount(); });
}

test("the words go once, and a row mounted again still says they went", async () => {
  await row(async (r) => {
    expect(r()).toMatchObject({ offered: true, sent: false });
    await act(async () => { r().send(); r().send(); await new Promise((f) => setTimeout(f, 20)); });
    expect(sends.map((s) => [s[0], s[1], s[3]])).toContainEqual(["c1", "Split step 2.", "late-answer_1234"]);
    // Two presses before the row redrew are one message: one id.
    expect(new Set(sends.map((s) => s[3])).size).toBe(1);
    expect(useInboxStore.getState().pendingMessages.c1).toHaveLength(1);
  });
  await row(async (r) => expect(r().sent).toBe(true));
});

test("words another device sent count as sent once the message is here", async () => {
  useInboxStore.setState({ messages: { c1: [{ _id: "m9", role: "user", content: "Split step 2.", timestamp: 2000, client_id: "late-answer_1234" }] } } as any);
  await row(async (r) => {
    expect(r().sent).toBe(true);
    r().send();
    expect(sends).toEqual([]);
  });
});

test("nothing is offered to someone who cannot command the session, nor for a choice without words", async () => {
  await row(async (r) => expect(r().offered).toBe(false), "");
  useInboxStore.setState({ sessions: { c1: { _id: "c1", user_id: "someone-else", message_count: 3 } } } as any);
  await row(async (r) => expect(r().offered).toBe(false));
});
