import { dom, w, restoreGlobals } from "../../components/__tests__/fixtures/composeDom";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { retryPendingSend, useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { subscribeComposeHandoff, type ComposeHandoff } from "../composeBridge";
import { rememberUploadedImage, uploadedImageSrc } from "../uploadedImages";
import { applyComposeHandoff, handOffComposeStart, receiveComposeHandoffs } from "../composeHandoff";

// The popup and the main window are two renderers with two stores. One process
// holds one store, so the popup's half runs first and its steps are recorded
// off the real channel; the store is then emptied and stands in for the main
// window, which plays them back.

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const REAL_ID = "jx7000000000000000000000handoff1"; // 32 chars => isConvexId
const TEXT = "[Image 1] moving machines does not work";
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (ready: () => boolean) => {
  const deadline = Date.now() + 4_000;
  while (!ready() && Date.now() < deadline) await tick(10);
  expect(ready()).toBe(true);
};
const st = () => useInboxStore.getState();
let calls: Array<{ action: string; args: any[] }> = [];
let land: () => void = () => {};

function emptyWindow() {
  useInboxStore.setState({
    currentUser: { _id: "user_handoff", name: "Tester" } as any,
    sessions: {}, conversations: {}, messages: {}, drafts: {}, pending: {}, pendingMessages: {}, pendingSessionCreates: {}, recentVisits: [],
  } as any);
  calls = [];
  const created = new Promise<void>((r) => { land = r; });
  (st() as any)._setDispatch(async (action: string, args: any[]) => {
    calls.push({ action, args });
    if (action === "createSession") { await created; return REAL_ID; }
    return undefined;
  });
}
beforeEach(emptyWindow);

/** One lock manager for both windows: a name is granted in turn, and
 *  endSender stands for the popup closing or crashing. */
const held = new Map<string, { free: () => void; done: Promise<void> }>();
const locks = {
  request: async (name: string, run: () => unknown) => {
    while (held.has(name)) await held.get(name)!.done;
    let free = () => {};
    const done = new Promise<void>((r) => { free = r; });
    held.set(name, { free: () => { held.delete(name); free(); }, done });
    await Promise.race([run(), done]);
    held.get(name)?.free();
  },
};
const holdAsPopup = (clientId: string) => void locks.request(`codecast-compose-send:${clientId}`, () => new Promise(() => {}));
const endSender = (clientId: string) => held.get(`codecast-compose-send:${clientId}`)!.free();
beforeEach(() => { held.clear(); Object.defineProperty(navigator, "locks", { value: locks, configurable: true }); });
const sends = () => calls.filter((c) => c.action === "sendMessage").map((c) => c.args);

/** The popup: a send with a picture still uploading, its create, the upload
 *  and the expanded words landing after it. */
async function popupSends(): Promise<{ stubId: string; clientId: string; steps: ComposeHandoff[] }> {
  const all: ComposeHandoff[] = [];
  const off = subscribeComposeHandoff((s) => all.push(s));
  const { stubId, materialize } = st().beginOptimisticSession({
    agentType: "claude_code", projectPath: "/src/app", gitRoot: "/src/app", deferCreate: true,
    create: (id) => st().createSessionFromStub(id),
  });
  const clientId = st().addOptimisticMessage(stubId, TEXT, [{ media_type: "image/png", preview_url: "blob:x", uploading: true }] as any) as unknown as string;
  void handOffComposeStart(stubId, materialize());
  await until(() => all.length === 1);
  land();
  await until(() => all.some((s) => s.convexId));
  rememberUploadedImage("kg1", new Blob(["png"], { type: "image/png" }));
  st().resolvePendingUploads(REAL_ID, clientId, [{ media_type: "image/png", storage_id: "kg1" }] as any);
  st().stampPendingDispatchContent(REAL_ID, clientId, `${TEXT} (expanded)`);
  st().settleOptimisticMessage(REAL_ID, clientId);
  await until(() => all.some((s) => s.message?._isSettled));
  off();
  return { stubId, clientId, steps: all };
}

test("the main window holds the session and its message before the server answers, and never sends it", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();

  const convexAt = steps.findIndex((s) => s.convexId);
  expect(convexAt).toBeGreaterThan(0);
  applyComposeHandoff(steps[0]);
  expect(st().sessions[stubId]).toMatchObject({ project_path: "/src/app", message_count: 0, title: TEXT });
  expect(st().pendingMessages[stubId]).toMatchObject([{ _clientId: clientId, content: TEXT, images: [{ preview_url: "blob:x", uploading: true }] }]);
  expect(st().recentVisits.map((v) => v.key)).toEqual([stubId]);
  // A follow-up typed now waits for the popup's create instead of making one.
  const followUp = st().awaitConvexId(stubId);

  for (const s of steps.slice(1)) applyComposeHandoff(s);
  expect(await followUp).toBe(REAL_ID);
  expect(st().sessions[stubId]).toBeUndefined();
  expect(st().sessions[REAL_ID]).toBeDefined();
  expect(st().recentVisits.map((v) => v.key)).toEqual([REAL_ID]);
  expect(st().pendingMessages[REAL_ID]).toHaveLength(1);
  expect(st().pendingMessages[REAL_ID][0]).toMatchObject({ _clientId: clientId, images: [{ storage_id: "kg1" }], _dispatchContent: `${TEXT} (expanded)`, _isSettled: true });
  await tick(50);
  expect(calls.filter((c) => c.action === "createSession" || c.action === "sendMessage")).toEqual([]);
});

test("the create landing first does not make this window send words the popup is still expanding", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();
  applyComposeHandoff({ ...steps[0], message: { ...steps[0].message!, images: undefined } });
  applyComposeHandoff({ conversationId: stubId, convexId: REAL_ID });
  await tick(50);
  expect(st().pendingMessages[REAL_ID]?.[0]).toMatchObject({ _clientId: clientId });
  expect(calls.filter((c) => c.action === "sendMessage")).toEqual([]);
});

test("a handoff that arrives after the server's row and the echo adds nothing twice", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();
  st().syncRecord("sessions", REAL_ID, { _id: REAL_ID, session_id: stubId, title: "t", message_count: 1, updated_at: 5, agent_type: "claude_code" });
  st().setMessages(REAL_ID, [{ _id: "m1", role: "user", content: TEXT, timestamp: 5, client_id: clientId }] as any, { initialized: true } as any);
  for (const s of steps) applyComposeHandoff(s);
  expect(st().sessions[stubId]).toBeUndefined();
  expect(st().pendingSessionCreates).toEqual({});
  expect(Object.values(st().pendingMessages).flat()).toEqual([]);
});

test("the popup hears when a window took the session, and hears nothing when none is there", async () => {
  const start = () => {
    const { stubId, materialize } = st().beginOptimisticSession({ agentType: "claude_code", projectPath: "/src/app", deferCreate: true, create: (id) => st().createSessionFromStub(id) });
    st().addOptimisticMessage(stubId, "hello");
    return Promise.race([handOffComposeStart(stubId, materialize()).then((id) => id === stubId), tick(200).then(() => false)]);
  };
  expect(await start()).toBe(false);
  const off = receiveComposeHandoffs();
  expect(await start()).toBe(true);
  off();
});

test("an uploaded picture crosses with its bytes, so the other window paints it without the server", async () => {
  const { stubId, steps } = await popupSends();
  const landed = steps.find((s) => s.message?.images?.[0]?.storage_id === "kg1")!;
  expect(Object.keys(landed.pictures ?? {})).toEqual(["kg1"]);
  expect(steps.filter((s) => Object.keys(s.pictures ?? {}).length)).toHaveLength(1);

  emptyWindow();
  expect(uploadedImageSrc("kg2")).toBeUndefined();
  applyComposeHandoff({ conversationId: stubId, message: landed.message, pictures: { kg2: new Blob(["png"], { type: "image/png" }) } });
  expect(uploadedImageSrc("kg2")).toStartWith("blob:");
});

test("a follow-up typed here goes out after the popup's first message, however long its upload takes", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();
  holdAsPopup(clientId);
  applyComposeHandoff(steps[0]);
  const followUp = st().addOptimisticMessage(stubId, "and the tests") as unknown as string;
  st().sendMessageWhenReady(stubId, "and the tests", undefined, followUp);
  applyComposeHandoff({ conversationId: stubId, convexId: REAL_ID });
  await tick(400);
  expect(st().pendingMessages[REAL_ID]).toHaveLength(2);
  expect(sends()).toEqual([]);
  for (const s of steps.slice(1)) applyComposeHandoff(s); // uploaded, then taken by the server
  await until(() => sends().length > 0);
  await tick(50);
  expect(sends()).toMatchObject([[REAL_ID, "and the tests", null, followUp]]);
});

test("a popup that ends before it sent leaves the send to this window, with its bytes and its place in line", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();
  holdAsPopup(clientId);
  applyComposeHandoff({ ...steps[0], message: { ...steps[0].message!, images: undefined } });
  applyComposeHandoff({ conversationId: stubId, message: { ...steps[0].message!, images: undefined, _dispatchContent: `${TEXT} (expanded)` } });
  applyComposeHandoff({ conversationId: stubId, convexId: REAL_ID });
  const followUp = st().addOptimisticMessage(REAL_ID, "and the tests") as unknown as string;
  st().sendMessageWhenReady(REAL_ID, "and the tests", undefined, followUp);
  await tick(1_300);
  expect(sends()).toEqual([]); // the popup still lives
  endSender(clientId);
  await until(() => sends().length > 0);
  expect(sends()[0]).toMatchObject([REAL_ID, `${TEXT} (expanded)`, null, clientId]);
  await until(() => sends().length > 1);
  expect(sends()[1]).toMatchObject([REAL_ID, "and the tests", null, followUp]);
});

test("a popup that ends before its create landed has this window create the session and send", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();
  holdAsPopup(clientId);
  applyComposeHandoff({ ...steps[0], message: { ...steps[0].message!, images: undefined } });
  await tick();
  endSender(clientId);
  land();
  await until(() => sends().length > 0);
  expect(calls.filter((c) => c.action === "createSession")).toHaveLength(1);
  expect(sends()).toMatchObject([[REAL_ID, TEXT, null, clientId]]);
});

test("a picture lost with the popup fails the send in sight instead of sending without it", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();
  holdAsPopup(clientId);
  applyComposeHandoff(steps[0]);
  applyComposeHandoff({ conversationId: stubId, convexId: REAL_ID });
  await tick();
  endSender(clientId);
  await until(() => !!st().pendingMessages[REAL_ID]?.[0]?._isFailed);
  expect(st().pendingMessages[REAL_ID][0].images ?? []).toEqual([]);
  expect(sends()).toEqual([]);
});

test("the agent's own copy of a sent picture paints from the bytes that were sent", async () => {
  const { clientId } = await popupSends();
  const sent = uploadedImageSrc("kg1");
  expect(sent).toStartWith("blob:");
  const echo = (images: any[]) => st().setMessages(REAL_ID, [{ _id: "m1", role: "user", content: TEXT, timestamp: Date.now(), client_id: clientId, images }] as any, { initialized: true } as any);
  echo([{ media_type: "image/jpeg", storage_id: "kg-agent" }]);
  expect(st().pendingMessages[REAL_ID] ?? []).toEqual([]);
  expect(uploadedImageSrc("kg-agent")).toBe(sent);
});

test("an echo that lost a picture is not paired by place", async () => {
  const { clientId } = await popupSends();
  st().resolvePendingUploads(REAL_ID, clientId, [{ media_type: "image/png", storage_id: "kg1" }, { media_type: "image/png", storage_id: "kg-other" }] as any);
  st().setMessages(REAL_ID, [{ _id: "m1", role: "user", content: TEXT, timestamp: Date.now(), client_id: clientId, images: [{ media_type: "image/jpeg", storage_id: "kg-one-of-two" }] }] as any, { initialized: true } as any);
  expect(uploadedImageSrc("kg-one-of-two")).toBeUndefined();
});

test("Retry on a handed-over message that failed sends it from this window", async () => {
  const { stubId, clientId, steps } = await popupSends();
  emptyWindow();
  applyComposeHandoff({ ...steps[0], message: { ...steps[0].message!, images: undefined } });
  applyComposeHandoff({ conversationId: stubId, message: { ...steps[0].message!, images: undefined, _isFailed: true } });
  expect(st().pendingMessages[stubId]?.[0]).toMatchObject({ _isFailed: true });
  land();
  await tick();
  expect(await retryPendingSend(stubId, clientId, TEXT)).toBe("resent");
  await until(() => calls.some((c) => c.action === "sendMessage"));
  expect(calls.filter((c) => c.action === "sendMessage")).toMatchObject([{ args: [REAL_ID, TEXT, null, clientId] }]);
});

test("a thread whose agent was switched before sending is still named from its first words", () => {
  for (const [from, to] of [["codecast", "claude_code"], ["claude_code", "codecast"]]) {
    const { stubId } = st().beginOptimisticSession({ agentType: from, deferCreate: true, create: async () => REAL_ID });
    st().setConversationAgent(stubId, to as any);
    st().addOptimisticMessage(stubId, "fix the login page");
    expect(st().sessions[stubId].title).toBe("fix the login page");
    expect((st().conversations[stubId] as any).title).toBe("fix the login page");
  }
});
