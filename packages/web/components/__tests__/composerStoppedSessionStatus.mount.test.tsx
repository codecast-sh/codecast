import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: noop, info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// ct-107275: a session whose agent stopped (the sidebar row reads "Error ·
// Agent stopped") reaches the composer as disconnected, and the composer's
// status line said only "Session idle", in an inert span. The person clicked
// those words, nothing happened, and nothing told them a message would bring
// the session back. For the session's own runner the status line must say
// what a message does and be a control that restarts it, once.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_ID = "jx70000000000000000000000stopped"; // 32 chars => isConvexId
const ME = "user_stopped_test";

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({
    onUpdate: () => () => {},
    localQueryResult: () => undefined,
    localQueryLogs: () => undefined,
    journal: () => undefined,
  });
  return client;
}

const recoveries: string[] = [];

beforeEach(() => {
  recoveries.length = 0;
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  const row = { _id: CONV_ID, user_id: ME, status: "active", agent_type: "claude_code", title: "Windows coding agent port" };
  useInboxStore.setState({
    convCommand: async (_id: string, command: string) => { recoveries.push(command); return undefined; },
    restartSession: async () => { recoveries.push("restartSession"); return undefined; },
    sessions: { [CONV_ID]: row },
    conversations: { [CONV_ID]: row },
    pendingMessages: {},
    pendingMessageStatus: {},
    drafts: {},
    currentSessionId: null,
    currentUser: { _id: ME, name: "Tester" } as any,
  } as any);
});

async function mountStopped() {
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        {/* What ConversationView passes for a stopped session: disconnected,
            and composerAgentStatus() drops the agent status to undefined. */}
        <MessageInput conversationId={CONV_ID} status="active" sessionId="sess_stopped" agentType="claude_code" agentStatus={undefined} isSessionDisconnected />
      </ConvexProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const meta = container.querySelector("[data-cc-composer-meta]") as HTMLElement | null;
  const cleanup = async () => { await act(async () => { root.unmount(); }); container.remove(); };
  return { meta, cleanup };
}

/** The status line's left part: the meta row minus its trailing controls. */
function statusNode(meta: HTMLElement): HTMLElement {
  return (meta.firstElementChild as HTMLElement) ?? meta;
}

test("a stopped session's composer status says what a message does", async () => {
  const { meta, cleanup } = await mountStopped();
  try {
    expect(meta).not.toBeNull();
    const text = statusNode(meta!).textContent ?? "";
    // It must not be the bare, unexplained "Session idle".
    expect(text.trim()).not.toBe("Session idle");
    expect(text).toMatch(/message|send/i);
  } finally {
    await cleanup();
  }
});

test("a stopped session's composer status is a control that restarts it once", async () => {
  const { meta, cleanup } = await mountStopped();
  try {
    expect(meta).not.toBeNull();
    const status = statusNode(meta!);
    expect(recoveries).toEqual([]); // nothing restarts it on its own
    const button = status.querySelector("button") as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(recoveries.length).toBe(1);
    expect(["resumeSession", "restartSession"]).toContain(recoveries[0]);
    expect(status.textContent ?? "").toMatch(/restarting|resuming|starting/i);
  } finally {
    await cleanup();
  }
});

test("a viewer who cannot command the session reads the words with nothing to click", async () => {
  useInboxStore.setState({ currentUser: { _id: "someone_else", name: "Teammate" } as any } as any);
  const { meta, cleanup } = await mountStopped();
  try {
    const status = statusNode(meta!);
    expect(status.textContent ?? "").toMatch(/message|send/i);
    expect(status.querySelector("button")).toBeNull();
  } finally {
    await cleanup();
  }
});
