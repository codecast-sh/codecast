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
import { forgetSacred } from "../../lib/composerSacredInput";
import type { TeammateBox } from "../CollabComposer";

// Someone else's session gets the session's own input box, not a smaller one,
// for anyone who may send into it. Its sends go the way the owner's do; the
// server decides which wait for the owner (convex teamSuggestions.test.ts).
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
  // What a composer held outlives its unmount by design; no test inherits another's.
  forgetSacred(CONV_ID);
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

async function boxFor(access_level: string | undefined, check: (box: TeammateBox | null, container: any) => void, agent_type = "claude_code") {
  const { CollabComposer } = await import("../CollabComposer");
  let box: TeammateBox | null = null;
  const conversation = { _id: CONV_ID, user_id: OWNER, team_id: TEAM, agent_type, access_level, user: { name: "Olive Owner" } } as any;
  await mounted(<CollabComposer conversation={conversation} renderInput={(b) => { box = b; return <div data-full-box />; }} />, (c) => check(box, c));
}

for (const level of ["team", "shared"]) {
  test(`a hosted session read as ${level} offers no box, no Stop and no request, from the first paint`, async () => {
    await boxFor(level, (box, c) => {
      expect(box).toBeNull();
      expect(c.querySelector("textarea, button")).toBeNull();
      expect(c.textContent).toContain("Only Olive Owner can send here");
    }, "codecast");
  });
}

test("an assigned owner of a hosted session gets the full box", async () => {
  await boxFor("owner", (box) => { expect(box).toBeTruthy(); }, "codecast");
});

test("a teammate gets the session's own box at once, before the grant is read", async () => {
  await boxFor("team", (box, c) => {
    expect(c.querySelector("[data-full-box]")).toBeTruthy();
    expect(c.textContent).not.toContain("Request to send");
    expect(box!.placeholder).toBe("Message Olive Owner's session…");
    expect(box!.imageRefusal).toBeUndefined();
  });
});

test("while the owner is in the session, a teammate's box says so and takes no pictures", async () => {
  useInboxStore.setState({ teamMembers: [{ _id: OWNER, name: "Olive Owner", roster_team: TEAM, presence_state: "active", viewing_conversation_id: CONV_ID }] } as any);
  await boxFor("team", (box) => {
    expect(box!.placeholder).toContain("Suggest to");
    expect(box!.imageRefusal).toBeTruthy();
  });
});

test("before the server says who the viewer is, a roster member's session has the full box and a stranger's the small one", async () => {
  useInboxStore.setState({ teamMembers: [{ _id: OWNER, name: "Olive Owner", roster_team: TEAM }] } as any);
  await boxFor(undefined, (box) => { expect(box).toBeTruthy(); });
  await boxFor("shared", (box) => { expect(box).toBeNull(); });
  useInboxStore.setState({ teamMembers: [] } as any);
  await boxFor(undefined, (box) => { expect(box).toBeNull(); });
});

test("a box told to rest open is full width while nobody types in it", async () => {
  const { MessageInput } = await import("../MessageInput");
  const wide = async (restsOpen: boolean) => {
    let found = false;
    await mounted(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" restsOpen={restsOpen} />, (c) => { found = !!c.querySelector("textarea").closest(".conv-col"); });
    return found;
  };
  expect(await wide(true)).toBe(true);
  expect(await wide(false)).toBe(false);
});

test("a share link viewer without send access keeps the small box that asks for it", async () => {
  await boxFor("shared", (box, c) => {
    expect(box).toBeNull();
    expect(c.textContent).toContain("Request to send");
  });
});

const reactProps = (el: any) => el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!];
const enter = (ta: any, mods: Record<string, boolean>) => ({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });

async function type(node: any, mods: Record<string, boolean>, before: string, after: string, done?: () => boolean) {
  await mounted(node, async (c) => {
    const ta = c.querySelector("textarea");
    expect(ta.value).toBe(before);
    await act(async () => { reactProps(ta).onKeyDown(enter(ta, mods)); await new Promise((r) => setTimeout(r, 30)); });
    // A send leaves after async work of its own; a loaded machine takes longer than any fixed pause.
    for (const end = Date.now() + 3_000; done && !done() && Date.now() < end;) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(ta.value).toBe(after);
  });
}

for (const [name, mods] of [["Enter", {}], ["\u2318\u21b5", { metaKey: true }], ["Ctrl+Enter", { ctrlKey: true }]] as Array<[string, Record<string, boolean>]>) {
  // Mid-turn, for the owner and a teammate alike: the box has no queue to hold words in.
  test(`${name} sends the words at once while the agent works, on the session's own durable rail`, async () => {
    const { MessageInput } = await import("../MessageInput");
    const dispatched: Array<[string, any]> = [];
    (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any) => { dispatched.push([action, args]); });
    useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "try the other branch" } } } as any);
    const sends = () => dispatched.filter(([action]) => action === "sendMessage");
    await type(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" agentStatus="working" isThinking isConversationLive onSendEscape={() => {}} />, mods, "try the other branch", "", () => sends().length > 0);
    expect(sends().map(([, args]) => args.slice(0, 2))).toEqual([[CONV_ID, "try the other branch"]]);
    expect(dispatched.map(([action]) => action)).not.toContain("queueMessage");
    // The bubble holds the words until the server has them, a reload included.
    expect((useInboxStore.getState().pendingMessages[CONV_ID] ?? []).map((m: any) => m.content)).toEqual(["try the other branch"]);
  });

  test(`${name} with a refused picture keeps the words, the quote and the picture`, async () => {
    const { MessageInput } = await import("../MessageInput");
    const dispatched: string[] = [];
    (useInboxStore.getState() as any)._setDispatch(async (action: string) => { dispatched.push(action); });
    const image = { storageId: "st_mate", name: "shot.png", type: "image/png", previewUrl: "blob:m" };
    useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "look", draft_image_storage_ids: [image] } } } as any);
    useInboxStore.getState().addReviewComment(CONV_ID, { id: "q1", messageId: "m1", blockIndex: 0, quote: "the line", body: "tighten this", createdAt: 1 });
    await type(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" imageRefusal="words only" />, mods, "look", "look");
    expect(dispatched).not.toContain("sendMessage");
    expect(useInboxStore.getState().reviewComments[CONV_ID]?.map((c: any) => c.id)).toEqual(["q1"]);
    expect((useInboxStore.getState().drafts[CONV_ID] as any)?.draft_image_storage_ids?.[0]?.storageId).toBe("st_mate");
  });

  test(`${name} with a quoted gallery picture is refused the same way, keeping the words and the quote`, async () => {
    const { MessageInput } = await import("../MessageInput");
    const dispatched: string[] = [];
    (useInboxStore.getState() as any)._setDispatch(async (action: string) => { dispatched.push(action); });
    useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "look" } } } as any);
    useInboxStore.getState().addReviewComment(CONV_ID, { id: "q2", messageId: "m1", blockIndex: 0, quote: "", body: "this corner", createdAt: 1, image: { src: "https://example.com/shot.png", storageId: "st_gallery" } });
    await type(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" imageRefusal="words only" />, mods, "look", "look");
    expect(dispatched).not.toContain("sendMessage");
    expect(useInboxStore.getState().reviewComments[CONV_ID]?.map((c: any) => c.id)).toEqual(["q2"]);
  });
}
