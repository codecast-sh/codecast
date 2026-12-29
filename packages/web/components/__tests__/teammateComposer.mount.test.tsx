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
import { armJointSend, setJointCandidates } from "../../lib/jointSend";
import { getFunctionName } from "convex/server";
import type { TeammateBox } from "../CollabComposer";

// Someone else's session gets the session's own input box, not a smaller one,
// for anyone who may send into it. Every send of a teammate's words asks the
// server whether its owner is there to take them first.
// Run: bun test components/__tests__/teammateComposer.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_ID = "jx70000000000000000000000matebox"; // 32 chars => isConvexId
const ME = "user_mate";
const OWNER = "user_owner";
const TEAM = "team_1";

let mutation: (ref: any, args: any) => Promise<any> = async () => null;

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = (ref: any, args: any) => mutation(ref, args);
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  // What a composer held outlives its unmount by design; no test inherits another's.
  forgetSacred(CONV_ID);
  mutation = async () => null;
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

async function boxFor(access_level: string, check: (box: TeammateBox | null, container: any) => Promise<void> | void, populate?: any) {
  const { CollabComposer } = await import("../CollabComposer");
  let box: TeammateBox | null = null;
  const conversation = { _id: CONV_ID, user_id: OWNER, team_id: TEAM, agent_type: "claude_code", access_level, user: { name: "Olive Owner" } } as any;
  await mounted(<CollabComposer conversation={conversation} onPopulateInput={populate} renderInput={(b) => { box = b; return <div data-full-box />; }} />, (c) => check(box, c));
}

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

test("a share link viewer without send access keeps the small box that asks for it", async () => {
  await boxFor("shared", (box, c) => {
    expect(box).toBeNull();
    expect(c.textContent).toContain("Request to send");
  });
});

const reactProps = (el: any) => el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!];
const enter = (ta: any, mods: Record<string, boolean>) => ({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });

async function type(node: any, mods: Record<string, boolean>, before: string, after: string) {
  await mounted(node, async (c) => {
    const ta = c.querySelector("textarea");
    expect(ta.value).toBe(before);
    await act(async () => { reactProps(ta).onKeyDown(enter(ta, mods)); await new Promise((r) => setTimeout(r, 30)); });
    expect(ta.value).toBe(after);
  });
}

// The roster can be loading or behind; only the server knows who is there now.
test("with no owner on this window's roster, the words still go through the server's check", async () => {
  const calls: Array<{ name: string; args: any }> = [];
  mutation = async (ref, args) => { calls.push({ name: getFunctionName(ref), args }); return { suggestion_id: "s1" }; };
  await boxFor("team", async (box) => {
    expect(box!.placeholder).not.toContain("Suggest");
    let sent: boolean | undefined;
    await act(async () => { sent = await box!.onSend!("try the other branch"); });
    expect(sent).toBe(true);
  });
  const sends = calls.filter((c) => c.name === "pendingMessages:sendSessionMessage");
  expect(sends.map((c) => c.args)).toEqual([{ to: CONV_ID, body: "try the other branch", direct: true, typed: "try the other branch" }]);
});

test("a refused send puts the words back in the box", async () => {
  mutation = async () => { throw new Error("You have 5 suggestions waiting here."); };
  const back: string[] = [];
  await boxFor("team", async (box) => {
    let sent: boolean | undefined;
    await act(async () => { sent = await box!.onSend!("one more thing"); });
    expect(sent).toBe(false);
  }, { current: (text: string) => { back.push(text); } });
  expect(back).toEqual(["one more thing"]);
});

for (const [name, mods] of [["Enter", {}], ["\u2318\u21b5", { metaKey: true }], ["Ctrl+Enter", { ctrlKey: true }]] as Array<[string, Record<string, boolean>]>) {
  test(`${name} sends a teammate's words to the server's check, held for nothing`, async () => {
    const { MessageInput } = await import("../MessageInput");
    const sent: unknown[][] = [];
    const dispatched: string[] = [];
    (useInboxStore.getState() as any)._setDispatch(async (action: string) => { dispatched.push(action); });
    useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "try the other branch" } } } as any);
    await type(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" onTeammateSend={async (...args) => { sent.push(args); return true; }} />, mods, "try the other branch", "");
    expect(sent).toEqual([["try the other branch", undefined]]);
    expect(dispatched).not.toContain("sendMessage");
    expect(dispatched).not.toContain("queueMessage");
    expect(useInboxStore.getState().pendingMessages[CONV_ID] ?? []).toEqual([]);
  });

  test(`${name} with a refused picture keeps the words, the quote and the picture`, async () => {
    const { MessageInput } = await import("../MessageInput");
    const sent: unknown[] = [];
    const image = { storageId: "st_mate", name: "shot.png", type: "image/png", previewUrl: "blob:m" };
    useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "look", draft_image_storage_ids: [image] } } } as any);
    useInboxStore.getState().addReviewComment(CONV_ID, { id: "q1", messageId: "m1", blockIndex: 0, quote: "the line", body: "tighten this", createdAt: 1 });
    await type(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" imageRefusal="words only" onTeammateSend={async (t) => { sent.push(t); return true; }} />, mods, "look", "look");
    expect(sent).toEqual([]);
    expect(useInboxStore.getState().reviewComments[CONV_ID]?.map((c: any) => c.id)).toEqual(["q1"]);
    expect((useInboxStore.getState().drafts[CONV_ID] as any)?.draft_image_storage_ids?.[0]?.storageId).toBe("st_mate");
  });
}

test("Send together folds the others' drafts in, and clears them only once the turn went", async () => {
  const { MessageInput } = await import("../MessageInput");
  for (const ok of [false, true]) {
    forgetSacred(CONV_ID);
    const sent: unknown[][] = [];
    const claimed: string[] = [];
    useInboxStore.setState({ drafts: { [CONV_ID]: { draft_message: "mine" } } } as any);
    setJointCandidates(CONV_ID, "Mate", [{ user_id: "ann", from: "Ann", text: "hers" }], (c) => { claimed.push(...c.map((x) => x.text)); });
    armJointSend(CONV_ID);
    await type(<MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" onTeammateSend={async (...args) => { sent.push(args); return ok; }} />, {}, "mine", "");
    setJointCandidates(CONV_ID, "Mate", [], () => {});
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toContain('from="Ann"');
    expect(sent[0]![1]).toBe("mine");
    expect(claimed).toEqual(ok ? ["hers"] : []);
  }
});
