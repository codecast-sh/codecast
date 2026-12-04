import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: noop, info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { getFunctionName } from "convex/server";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// ct-105701. A reply sent to a session whose machine has stopped beating
// first reads "Waiting for <machine>, offline N". Once the stuck timer fires
// (30-60s) the status line fell to a bare "Disconnected" span: the machine
// name and offline time disappeared, and the only control beside it was
// Cancel ("Stop retrying and discard this message"). Past the stuck
// threshold the composer must still name the silent machine and offer a way
// to get the reply delivered other than throwing it away.
// Run: bun test components/__tests__/composerSilentMachineStuck.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_ID = "jx70000000000000000000silentmach"; // 32 chars => isConvexId
const MACHINE = "jb-m5-max";
const LAST_SEEN = Date.now() - 12 * 60_000;

function queryName(q: unknown): string {
  try { return typeof q === "string" ? q : getFunctionName(q as any); } catch { return ""; }
}

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).action = async () => null;
  (client as any).watchQuery = (q: unknown) => {
    const machine = queryName(q).includes("getConversationMachine") ? { label: MACHINE, hostname: MACHINE, last_seen: LAST_SEEN } : undefined;
    return { onUpdate: () => () => {}, localQueryResult: () => machine, localQueryLogs: () => undefined, journal: () => undefined };
  };
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({
    // The automatic resume reaches nobody (the machine is silent) and gives
    // up, which is when the status line falls to "Disconnected".
    convCommand: async () => { throw new Error("machine did not answer"); },
    sessions: {},
    conversations: {},
    pendingMessages: {},
    drafts: {},
    currentSessionId: null,
    currentUser: { _id: "user_silent_test", name: "Tester" } as any,
  } as any);
});

test("a reply stuck on a silent machine keeps naming the machine and offers more than discarding it", async () => {
  // Sent 3 minutes ago: past every stuck threshold (30-120s), inside the 10 minute banner window.
  useInboxStore.setState({
    pendingMessageStatus: {
      [CONV_ID]: { _id: CONV_ID, conversation_id: CONV_ID, message_id: "pm_silent_1", client_id: "c1", created_at: Date.now() - 3 * 60_000, retry_count: 0, status: "pending", content: "yes, go." },
    },
  } as any);
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={CONV_ID} status="active" sessionId="sess_silent" agentType="claude_code" />
      </ConvexProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const meta = container.querySelector("[data-cc-composer-meta]") as HTMLElement | null;
  const text = meta?.textContent ?? "";
  const buttons = Array.from(meta?.querySelectorAll("button") ?? []) as HTMLButtonElement[];
  const recovery = buttons.filter((b) => !/discard/i.test(b.title) && b.textContent?.trim() !== "Cancel");
  await act(async () => { root.unmount(); });
  container.remove();

  // Control: this is the stuck state the report describes (Cancel is offered).
  expect(buttons.some((b) => /discard/i.test(b.title))).toBe(true);
  expect(text).not.toContain("Waiting for connection");
  // The machine and how long it has been silent stay on the status line.
  expect(text).toContain(MACHINE);
  expect(text).toMatch(/offline/i);
  // Something other than discarding the reply: a retry, resend or restart.
  expect(recovery.map((b) => b.textContent?.trim())).not.toEqual([]);
});
