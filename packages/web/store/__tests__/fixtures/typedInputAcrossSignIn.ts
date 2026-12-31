// One browser profile over one sign-in's end and the next sign-in, driven by
// SCENARIO, through the real store, account boundary and disk cache. Its own
// process: the database, the principal tracker and the store are singletons.
import "fake-indexeddb/auto";
import { expect } from "bun:test";
import { AUTH_JWT_STORAGE_KEY as JWT, issueFakeToken, mapStorage } from "./fakeAuthToken";

const scenario = process.env.SCENARIO!;
(globalThis as any).window ??= globalThis;
(globalThis as any).localStorage = mapStorage();
localStorage.setItem(JWT, issueFakeToken("ada"));

const { default: Dexie } = await import("dexie");
const cache = await import("../../idbCache");
const { useInboxStore, whenCacheHydrated } = await import("../../inboxStore");
const { installAuthPrincipalBoundary } = await import("../../principalBoundary");
const { durableAuthStorage } = await import("../../../lib/durableAuthStorage");
const { markSignedOut } = await import("../../../lib/signedOutMark");
const { trackUpload } = await import("../../../lib/pendingUploads");
const { scheduleDraftWrite } = await import("../../../lib/pendingDraftWrites");
const { resumeTypedInput } = await import("../../../hooks/useResumeTypedInput");
installAuthPrincipalBoundary();

const state = () => useInboxStore.getState() as any;
const beat = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const hydrated = async () => { await beat(5); await whenCacheHydrated(); await beat(); };
/** What the server is sent, and by whom. */
const sent: Array<{ as: string; action: string; args: any[] }> = [];
const wire = (as: string, refuse = false) => state()._setDispatch(async (action: string, args: any[]) => {
  if (refuse) throw Object.assign(new Error("Not authenticated"), { data: { code: "UNAUTHENTICATED", retryable: true } });
  sent.push({ as, action, args });
  return null;
}, { owner: {} });
const signIn = async (who: string) => { durableAuthStorage.setItem(JWT, issueFakeToken(who, "s2")); await hydrated(); };
async function disk(): Promise<string> {
  const db = new Dexie("codecast-store");
  await db.open();
  const rows = await Promise.all(db.tables.map(async (table) => [table.name, await table.toArray()]));
  db.close();
  return JSON.stringify(rows.filter(([, list]) => (list as unknown[]).length));
}

const CONV = "c".repeat(32);
const ROW = { _id: CONV, session_id: "s", title: "a title only the server's list holds", updated_at: Date.now() };
await hydrated();
useInboxStore.setState({ currentUser: { _id: "ada" } } as any);
cache.writePatchesToIDB([{ op: "replace", path: ["currentUser"], value: 1 }, { op: "replace", path: ["sessions"], value: 1 }] as any, { currentUser: { _id: "ada" }, sessions: { [CONV]: ROW }, pending: {} });

// A send the server refused because the sign-in was ended, still in the outbox.
wire("ada", true);
state().addOptimisticMessage(CONV, "a queued send", undefined, "client-1");
state().sendMessage(CONV, "a queued send", undefined, "client-1");
// A draft with one picture uploaded and one still on its way, whose last words have not reached the store.
const png = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
trackUpload("blob:draft", png, new Promise(() => {}));
const pictures = [{ storageId: "stored-1", previewUrl: "blob:gone" }, { previewUrl: "blob:draft", uploading: true, name: "shot.png", type: "image/png" }];
state().setDraft(CONV, { draft_message: "half a tho", draft_image_storage_ids: pictures });
scheduleDraftWrite(CONV, () => state().setDraft(CONV, { draft_message: "half a thought", draft_image_storage_ids: pictures }));
// A session typed into but not started, open on screen: it exists on this device alone.
useInboxStore.setState({ sessions: { ...state().sessions, stub1: { _id: "stub1", session_id: "stub1", message_count: 0, updated_at: Date.now() }, stub2: { _id: "stub2", session_id: "stub2", message_count: 0, updated_at: Date.now() } } } as any);
state().setDraft("stub1", { draft_message: "a session to start" });
// A message painted as sent, waiting on its picture.
trackUpload("blob:sending", png, new Promise(() => {}));
state().addOptimisticMessage(CONV, "look at this", [{ media_type: "image/png", preview_url: "blob:sending", uploading: true }], "client-2");
// A chat line waiting on its picture.
trackUpload("blob:line", png, new Promise(() => {}));
state().paintChatSend("room", "a line in chat", "line-1", { attachments: [{ storage_id: "", preview_url: "blob:line", name: "shot.png", type: "image/png" }] });
await beat(400);

// Its sign-in ends: the library removes the token, and the boundary does the rest.
if (scenario === "asked-to-sign-out") markSignedOut("ada");
durableAuthStorage.removeItem(JWT);
expect(state().drafts).toEqual({});
await beat(400);
expect(await disk()).not.toContain("a title only the server's list holds");

const typed = ["a queued send", "half a thought", "look at this", "a session to start", "a line in chat"];
if (scenario === "asked-to-sign-out") {
  for (const words of typed) expect(await disk()).not.toContain(words);
} else {
  for (const words of typed) expect(await disk()).toContain(words);
  // A window opened on the sign-in page meanwhile reads the disk, and is served nothing.
  expect(await cache.loadCache(["drafts", "sessions", "pendingMessages"])).toBeNull();
  for (const words of typed) expect(await disk()).toContain(words);
}

const uploads: string[] = [];
(globalThis as any).fetch = async (url: string, init: any) => {
  uploads.push(`${url}:${init.body.size}`);
  return new Response(JSON.stringify({ storageId: `stored-again-${uploads.length}` }), { status: 200 });
};
const convex = { mutation: async () => "https://upload.test" };

const next = scenario === "another-account" ? "bob" : "ada";
await signIn(next);
wire(next);
await resumeTypedInput(convex);
await beat(200);

const sends = sent.filter((s) => s.action === "sendMessage");
if (scenario === "same-person") {
  expect(state().drafts[CONV].draft_message).toBe("half a thought");
  expect(state().drafts[CONV].draft_image_storage_ids.map((i: any) => i.storageId)).toEqual(["stored-1", expect.stringMatching(/^stored-again/)]);
  expect(state().sessions.stub1).toMatchObject({ _id: "stub1", _hasDraft: true });
  expect(state().sessions.stub2).toBeUndefined();
  expect(state().drafts.stub1.draft_message).toBe("a session to start");
  expect(uploads).toEqual(["https://upload.test:3", "https://upload.test:3", "https://upload.test:3"]);
  // Under the id it was first sent with, so the server takes it once.
  const lines = sent.filter((s) => s.action === "dispatchChatSend");
  expect(lines.map((s) => s.args.slice(0, 3))).toEqual([["room", "a line in chat", "line-1"]]);
  expect(lines[0].args[3].attachments[0].storage_id).toStartWith("stored-again");
  expect(sends.map((s) => [s.args[1], s.args[3]]).sort()).toEqual([["a queued send", "client-1"], ["look at this", "client-2"]]);
  expect(sends.find((s) => s.args[3] === "client-2")!.args[2]).toEqual([expect.stringMatching(/^stored-again/)]);
  expect(await disk()).not.toContain("keptInput:v1:");
} else {
  expect(state().drafts).toEqual({});
  expect(state().pendingMessages).toEqual({});
  expect(sends).toEqual([]);
  expect(uploads).toEqual([]);
  for (const words of typed) expect(await disk()).not.toContain(words);
}
console.log(`${scenario} verified`);
process.exit(0);
