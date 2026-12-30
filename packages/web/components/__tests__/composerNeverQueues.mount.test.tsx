// Nothing typed in the composer waits for the agent to finish. While a turn
// runs, ⌘↵ sends at once exactly as Enter does, and texts an earlier build held
// in this window until the turn ended go out as soon as their session opens.
// Run: bun test components/__tests__/composerNeverQueues.mount.test.tsx
import { dom, restoreGlobals, w } from "./fixtures/composeDom";
import { freshDictationHarness, flush, mountComposer } from "./fixtures/dictationComposer";
import { act } from "react";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// React's old-browser input path watches a focused field through these, which jsdom
// lacks: a second test's focus threw, and in CI that now and then failed the test.
w.HTMLElement.prototype.attachEvent = () => {};
w.HTMLElement.prototype.detachEvent = () => {};

// A real session's 32 characters, a new one per test: a sent draft stays cleared for its session.
let run = 0;
let CONV = "";
const midTurn = () => ({ conversationId: CONV, status: "active", agentType: "claude_code", agentStatus: "working", isThinking: true, isConversationLive: true, onSendEscape: () => {}, onGateSend: undefined });
let calls: Array<[string, unknown]> = [];

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The store's boot read ends by clearing a signed-out cache, which would empty
// a test's own rows and user from under it.
beforeAll(async () => {
  for (let i = 0; i < 400 && !useInboxStore.getState().clientStateInitialized; i++) await new Promise((r) => setTimeout(r, 25));
  expect(useInboxStore.getState().clientStateInitialized).toBe(true);
}, 15_000);

beforeEach(() => {
  freshDictationHarness();
  calls = [];
  CONV = `jx7000000000000000000000noqueue${++run}`;
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args?.[1]]); });
  useInboxStore.setState({ queuedMessages: {}, pendingMessageStatus: {} } as any);
});

const sends = () => calls.filter(([a]) => a === "sendMessage" || a === "queueMessage");

for (const [name, mods] of [["Enter", {}], ["⌘↵", { metaKey: true }], ["Ctrl+↵", { ctrlKey: true }]] as const) {
  test(`${name} during a turn sends at once`, async () => {
    const c = await mountComposer({ initialDraft: `go left (${name})`, props: midTurn() });
    await act(async () => { c.textarea().focus(); });
    expect(c.container.querySelector("[data-cc-queue-send]")).toBeNull();
    await c.key("Enter", mods);
    await flush();
    expect(sends()).toEqual([["sendMessage", `go left (${name})`]]);
    expect(c.textarea().value).toBe("");
    await c.unmount();
  });
}

test("texts an earlier build held go out in order while the agent is still working", async () => {
  useInboxStore.getState().setQueuedMessagesFor(CONV, ["first", "second"]);
  const c = await mountComposer({ props: midTurn() });
  for (let i = 0; i < 100 && sends().length < 2; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(sends()).toEqual([["sendMessage", "first"], ["sendMessage", "second"]]);
  expect(useInboxStore.getState().getQueuedMessages(CONV)).toEqual([]);
  expect(c.container.textContent).not.toMatch(/queued/i);
  await c.unmount();
});
