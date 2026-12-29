import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: noop, info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
// See composerGateSendBatch.mount.test.tsx: entering from ChatMessage closes a module cycle.
import "../chat/ChatMessage";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import type { TeammateBox } from "../CollabComposer";

// Someone else's session gets the session's own input box, not a smaller one,
// for anyone who may send into it. While its owner is in the session, every
// way out of the box but a fork waits for them as a suggestion.
// Run: bun test components/__tests__/teammateComposer.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_ID = "jx70000000000000000000000matebox"; // 32 chars => isConvexId
const ME = "user_mate";
const OWNER = "user_owner";
const TEAM = "team_1";

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({
    sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, teamMembers: [],
    currentUser: { _id: ME, name: "Mate" } as any,
    teams: [{ _id: TEAM, name: "Team" }] as any,
    clientState: { ui: { active_team_id: TEAM } } as any,
  } as any);
});

async function mounted(node: any, check: (container: any) => Promise<void> | void) {
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<ConvexProvider client={fakeConvex()}>{node}</ConvexProvider>); });
  try { await check(container); } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
}

async function boxFor(access_level: string, check: (box: TeammateBox | null, container: any) => void) {
  const { CollabComposer } = await import("../CollabComposer");
  let box: TeammateBox | null = null;
  const conversation = { _id: CONV_ID, user_id: OWNER, team_id: TEAM, agent_type: "claude_code", access_level, user: { name: "Olive Owner" } } as any;
  await mounted(<CollabComposer conversation={conversation} renderInput={(b) => { box = b; return <div data-full-box />; }} />, (c) => check(box, c));
}

test("a teammate gets the session's own box at once, before the grant is read", async () => {
  await boxFor("team", (box, c) => {
    expect(c.querySelector("[data-full-box]")).toBeTruthy();
    expect(c.textContent).not.toContain("Request to send");
    expect(box!.placeholder).toBe("Message Olive Owner's session…");
    expect(box!.onSuggest).toBeUndefined();
  });
});

test("while the owner is in the session, a teammate's box suggests instead of sending", async () => {
  useInboxStore.setState({ teamMembers: [{ _id: OWNER, name: "Olive Owner", roster_team: TEAM, presence_state: "active", viewing_conversation_id: CONV_ID }] } as any);
  await boxFor("team", (box) => {
    expect(box!.placeholder).toContain("Suggest to");
    expect(typeof box!.onSuggest).toBe("function");
    expect(box!.imageRefusal).toBeTruthy();
  });
});

test("a share link viewer without send access keeps the small box that asks for it", async () => {
  await boxFor("shared", (box, c) => {
    expect(box).toBeNull();
    expect(c.textContent).toContain("Request to send");
  });
});

const reactProps = (el: any) => el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!];
const enter = (ta: any, mods: Record<string, boolean>) => ({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });

test("Enter and the queue chord both suggest: nothing goes to the session's own rail", async () => {
  const { MessageInput } = await import("../MessageInput");
  for (const [mods, queue] of [[{}, undefined], [{ metaKey: true }, true]] as const) {
    const suggested: unknown[][] = [];
    const dispatched: string[] = [];
    (useInboxStore.getState() as any)._setDispatch(async (action: string) => { dispatched.push(action); });
    useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "try the other branch" } } } as any);
    await mounted(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" onSuggest={(...args) => { suggested.push(args); }} />, async (c) => {
      const ta = c.querySelector("textarea");
      expect(ta.value).toBe("try the other branch");
      await act(async () => { reactProps(ta).onKeyDown(enter(ta, mods)); await new Promise((r) => setTimeout(r, 30)); });
      expect(ta.value).toBe("");
    });
    expect(suggested.map(([text, q]) => [text, q])).toEqual([["try the other branch", queue]]);
    expect(dispatched).not.toContain("sendMessage");
    expect(dispatched).not.toContain("queueMessage");
    expect(useInboxStore.getState().pendingMessages[CONV_ID] ?? []).toEqual([]);
  }
});

test("a suggestion holding a picture is refused and keeps the words and the picture", async () => {
  const { MessageInput } = await import("../MessageInput");
  const suggested: unknown[] = [];
  const image = { storageId: "st_mate", name: "shot.png", type: "image/png", previewUrl: "blob:m" };
  useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "look", draft_image_storage_ids: [image] } } } as any);
  await mounted(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" imageRefusal="words only" onSuggest={(t) => { suggested.push(t); }} />, async (c) => {
    const ta = c.querySelector("textarea");
    await act(async () => { reactProps(ta).onKeyDown(enter(ta, {})); await new Promise((r) => setTimeout(r, 30)); });
    expect(ta.value).toBe("look");
  });
  expect(suggested).toEqual([]);
});
