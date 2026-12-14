import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

// ct-111256. An agent's question docked above the message box, with its own
// "Answer in your own words" field: opening the conversation left the cursor
// in the message box, so a reply meant for the question was typed there and
// had to be cut and pasted into the question's field. The pane is mounted the
// way ConversationView mounts it: the docked card, then the real composer
// (which focuses itself on open), both empty.
// Run: bun test components/__tests__/dockedDecisionFocus.mount.test.tsx

mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: noop, info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { MemoryRouter } from "react-router";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
// See composerGateSendBatch.mount.test.tsx: entering from ChatMessage closes a module cycle.
import "../chat/ChatMessage";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_ID = "jx70000000000000000000000dockfoc"; // 32 chars => isConvexId

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: { _id: "user_dock_focus", name: "Tester" } as any } as any);
});

// An advisory `cast decide` ask: it docks (does not take the pane) and takes a typed answer.
const ask: any = {
  key: "decide:dfocus1",
  source: "decide",
  conversationId: CONV_ID,
  decisionId: "dfocus1",
  question: "Run the migration now, or wait for the weekend?",
  contextMd: "It locks the table for about a minute.",
  options: [{ label: "Now" }, { label: "Weekend" }],
  blocking: false,
  defaultOption: 1,
  createdAt: Date.now() - 60_000,
};

async function openConversation() {
  const { MessageInput } = await import("../MessageInput");
  const { ThreadDecisionCard } = await import("../SessionDecisionCard");
  const { ThemeContext } = await import("../ThemeProvider");
  const pane = w.document.createElement("div");
  w.document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MemoryRouter>
          <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>
            <ThreadDecisionCard conversationId={CONV_ID} asks={[ask]} stepper={null} />
            <MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" agentStatus="idle" autoFocusInput />
          </ThemeContext.Provider>
        </MemoryRouter>
      </ConvexProvider>,
    );
  });
  // The composer's own focus work runs over a frame or two.
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  return { pane, unmount: async () => { await act(async () => root.unmount()); pane.remove(); } };
}

test("opening a conversation with a question docked over an empty message box puts the cursor in the question's answer field", async () => {
  const { pane, unmount } = await openConversation();
  const words = pane.querySelector("input[data-decision-words]") as HTMLInputElement | null;
  const composer = pane.querySelector("[data-composer-field]") as HTMLTextAreaElement | null;
  // Both boxes are on screen, the question's docked (not the full-size sheet).
  expect(pane.querySelector("[data-session-decision]")!.classList.contains("decision-fold")).toBe(true);
  expect(words).not.toBeNull();
  expect(composer).not.toBeNull();
  const focused = w.document.activeElement;
  const where = focused === words ? "the question's answer field" : focused === composer ? "the message box" : `<${focused?.tagName?.toLowerCase()}>`;
  expect(where).toBe("the question's answer field");
  await unmount();
});
