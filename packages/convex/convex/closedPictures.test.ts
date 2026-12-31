import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import { CLOSED_PICTURE_REMOVE_PATH, CLOSED_PICTURE_ROUTE, CLOSED_PICTURE_UPLOAD_PATH, closedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { fetchClosedPicture, PICTURE_PASS_HEADER, PICTURE_PASS_MS, PICTURE_READER_HEADER } from "@codecast/shared/contracts/picturePass";
import worker from "../../../infra/picture-edge/worker";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { purgeAccountPass } from "./accountDelete";
import { hashToken } from "./apiTokens";
import { verifiedEchoImages } from "./lib/echoMatch";
import { latestImagePreviewUrl } from "./lib/messageReads";
import { sessionImages } from "./lib/sessionMedia";
import { storageBlob, storageUrl } from "./lib/storageUrl";
import { checkConversationAccess } from "./privacy";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

type Person = { user_id: Id<"users">; token: string };
let t: ReturnType<typeof convexTest>;
let ada: Person, mate: Person, stranger: Person;
let team: Id<"teams">, otherTeam: Id<"teams">, session: Id<"conversations">;

const person = (name: string, teams: Id<"teams">[]): Promise<Person> =>
  t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name });
    const secret = "secret_" + name;
    const device_id = "device_" + name;
    await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(secret), name, created_at: 1, last_used_at: 1, device_id });
    await ctx.db.insert("devices", { user_id, device_id, label: name, platform: "darwin", last_seen: 1 });
    for (const team_id of teams) await ctx.db.insert("team_memberships", { user_id, team_id, role: "member", joined_at: 1 } as any);
    return { user_id, token: presentToken(secret, device_id) };
  });

const upload = (as: string | null, body: BodyInit = PNG, ref: string = session, type = "image/png") =>
  t.fetch(CLOSED_PICTURE_UPLOAD_PATH, {
    method: "POST",
    headers: { ...(as ? { Authorization: "Bearer " + as } : {}), "Content-Type": type, "X-Codecast-Session": ref },
    body,
  });
const picture = async (body: BodyInit = PNG): Promise<string> => closedPictureToken((await (await upload(ada.token, body)).json()).url)!;
const open = (token: string, as?: Person) => t.fetch(CLOSED_PICTURE_ROUTE + token, { headers: as ? { "X-Api-Token": as.token } : {} });
const status = async (token: string, as?: Person) => (await open(token, as)).status;
const rowOf = (token: string) => t.run((ctx) => ctx.db.query("closed_pictures").withIndex("by_token", (q) => q.eq("token", token)).unique());
const share = (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.patch(session, fields as any));

beforeEach(async () => {
  t = convexTest(schema, allModules);
  [team, otherTeam] = await t.run(async (ctx) => [
    await ctx.db.insert("teams", { name: "Ours", created_at: 1, invite_code: "a" } as any),
    await ctx.db.insert("teams", { name: "Theirs", created_at: 1, invite_code: "b" } as any),
  ]);
  ada = await person("Ada", [team, otherTeam]);
  mate = await person("Mo", [team]);
  stranger = await person("Zed", [otherTeam]);
  session = await t.run((ctx) =>
    ctx.db.insert("conversations", {
      user_id: ada.user_id, team_id: team, is_private: false, auto_shared: true, team_visibility: "full",
      session_id: "uuid-1", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 0, status: "active",
    } as any),
  );
});

test("a member opens it; signed out, another workspace and a member who left do not", async () => {
  const token = await picture();
  const answer = await open(token, mate);
  expect(answer.status).toBe(200);
  expect(new Uint8Array(await answer.arrayBuffer())).toEqual(PNG);
  expect(answer.headers.get("content-type")).toBe("image/png");
  expect(answer.headers.get("cache-control")).toBe("private, no-store");
  expect(answer.headers.get("x-content-type-options")).toBe("nosniff");

  expect(await status(token)).toBe(401);
  expect(await status(token, stranger)).toBe(404);

  await t.run(async (ctx) => {
    const m = await ctx.db.query("team_memberships").withIndex("by_user_team", (q) => q.eq("user_id", mate.user_id).eq("team_id", team)).unique();
    await ctx.db.delete(m!._id);
  });
  expect(await status(token, mate)).toBe(404);
});

test("the app's own sign-in opens it, and a sign-in in the address does not", async () => {
  const token = await picture();
  const signedIn = t.withIdentity({ subject: `${mate.user_id}|session` });
  expect((await signedIn.fetch(CLOSED_PICTURE_ROUTE + token)).status).toBe(200);
  for (const name of ["token", "api_token", "X-Api-Token", "access_token"]) {
    expect((await t.fetch(`${CLOSED_PICTURE_ROUTE}${token}?${name}=${encodeURIComponent(mate.token)}`)).status).toBe(401);
  }
  const preflight = await t.fetch(CLOSED_PICTURE_ROUTE + token, { method: "OPTIONS" });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-headers")).toContain("Authorization");
});

test("the picture follows its session: private, back to the team, to another workspace", async () => {
  const token = await picture();
  await share({ is_private: true, auto_shared: false, team_visibility: "private" });
  expect(await status(token, mate)).toBe(404);
  expect(await status(token, ada)).toBe(200);
  await share({ is_private: false, auto_shared: true, team_visibility: "full" });
  expect(await status(token, mate)).toBe(200);
  await share({ team_id: otherTeam });
  expect(await status(token, mate)).toBe(404);
  expect(await status(token, stranger)).toBe(200);
});

test("a teammate who gets only the session's summary opens its picture by address, on purpose", async () => {
  const token = await picture();
  await share({ team_visibility: "summary" });
  const reads = (who: Person) => t.run(async (ctx) => checkConversationAccess(ctx as any, who.user_id, (await ctx.db.get(session))!));
  expect(await reads(mate)).toBe("denied");
  expect(await status(token, mate)).toBe(200);
  expect(await status(token, stranger)).toBe(404);
});

test("someone a private session was handed to opens its pictures, until it is taken back", async () => {
  const token = await picture();
  await share({ is_private: true, auto_shared: false, team_visibility: "private" });
  expect(await status(token, mate)).toBe(404);
  const row = await t.run((ctx) => ctx.db.insert("session_owners", { conversation_id: session, user_id: mate.user_id, added_by: ada.user_id, added_at: 1 } as any));
  expect(await status(token, mate)).toBe(200);
  expect(await status(token, stranger)).toBe(404);
  await t.run((ctx) => ctx.db.delete(row));
  expect(await status(token, mate)).toBe(404);
});

test("a public link to the session does not open its pictures", async () => {
  const token = await picture();
  await share({ share_token: "public" });
  expect(await status(token)).toBe(401);
  expect(await status(token, stranger)).toBe(404);
  // The share dialog counts them for the people of the session, and tells an outsider nothing.
  const count = (who: Person) => t.withIdentity({ subject: `${who.user_id}|session` }).query(api.closedPictures.countIn, { conversation_id: session });
  expect(await count(ada)).toBe(1);
  expect(await count(stranger)).toBe(0);
  expect(await t.query(api.closedPictures.countIn, { conversation_id: session })).toBe(0);
});

test("an expired temporary session opens its picture to nobody, and a deleted one takes it along", async () => {
  const token = await picture();
  await share({ temporary_expired_at: 5 });
  expect(await status(token, ada)).toBe(404);
  await t.run((ctx) => ctx.db.delete(session));
  expect(await status(token, mate)).toBe(404);
  expect(await status(token, ada)).toBe(200);
  // The purge that follows a session's delete takes the picture with it.
  const { storage_id } = (await rowOf(token))!;
  await t.mutation(internal.sessionDelete.purgeConversationRows, { conversation_id: session });
  expect(await status(token, ada)).toBe(404);
  expect(await t.run((ctx) => ctx.db.system.get(storage_id))).toBeNull();
});

test("refused, deleted and made up answer byte for byte the same", async () => {
  const refused = await picture();
  const deleted = await picture(JPEG);
  await t.fetch(CLOSED_PICTURE_REMOVE_PATH, { method: "POST", body: JSON.stringify({ api_token: ada.token, token: deleted }) });
  const lost = await picture();
  await t.run(async (ctx) => ctx.storage.delete((await ctx.db.query("closed_pictures").withIndex("by_token", (q) => q.eq("token", lost)).unique())!.storage_id));
  const answers = await Promise.all(
    ([[refused, stranger], [deleted, mate], [lost, mate], ["0".repeat(32), mate], ["not-a-token", mate], ["", mate]] as const).map(async ([token, who]) => {
      const r = await open(token, who);
      return { status: r.status, headers: [...r.headers].sort(), body: await r.text() };
    }),
  );
  expect(answers[0].status).toBe(404);
  for (const a of answers) expect(a).toEqual(answers[0]);
  // Signed out, a real address and a made-up one are the same too.
  const out = await Promise.all([refused, "0".repeat(32)].map(async (token) => { const r = await open(token); return [r.status, [...r.headers].sort(), await r.text()]; }));
  expect(out[0]).toEqual(out[1]);
});

test("only real pictures of 5 MB at most, filed under the caller's own session, are taken", async () => {
  expect((await upload(null)).status).toBe(401);
  expect((await upload("invalid")).status).toBe(401);
  expect((await upload(ada.token, SVG)).status).toBe(415);
  expect((await upload(ada.token, "plain words")).status).toBe(415);
  const big = new Uint8Array(5_000_001);
  big.set(PNG);
  expect((await upload(ada.token, big)).status).toBe(413);
  expect((await upload(ada.token, PNG, "")).status).toBe(400);
  expect((await upload(ada.token, PNG, "no-such-session")).status).toBe(400);
  expect((await upload(mate.token)).status).toBe(400);
  expect(await t.run((ctx) => ctx.db.query("closed_pictures").collect())).toEqual([]);
  expect(await t.run((ctx) => ctx.db.system.query("_storage").collect())).toEqual([]);
  // The bytes name the type, whatever the caller declares.
  expect((await open(await picture(JPEG), mate)).headers.get("content-type")).toBe("image/jpeg");
});

test("the storage id is in no answer, and no reader turns one into an address or bytes", async () => {
  const answer = await upload(ada.token);
  const { url, ...rest } = await answer.json();
  expect(rest).toEqual({});
  const token = closedPictureToken(url)!;
  const { storage_id } = (await rowOf(token))!;
  expect(JSON.stringify([url, [...(await open(token, mate)).headers]])).not.toContain(storage_id);

  const address = await t.run((ctx) => ctx.storage.getUrl(storage_id));
  expect(address).toBeTruthy();
  const signedIn = t.withIdentity({ subject: `${ada.user_id}|session` });
  expect(await signedIn.query(api.images.getImageUrl, { storageId: storage_id })).toBeNull();
  expect(await t.query(api.images.getImageUrl, { storageId: storage_id, api_token: ada.token })).toBeNull();
  expect(await signedIn.query(api.images.getImageUrls, { storageIds: [storage_id] })).toEqual({ [storage_id]: null });
  expect(await t.run((ctx) => storageUrl(ctx, storage_id))).toBeNull();
  expect(await t.run((ctx) => storageBlob(ctx as any, storage_id))).toBeNull();
  // An action has no database and asks through a query; a context that can do neither refuses.
  const asAction = (isClosed: boolean) => ({ storage: { getUrl: async () => "address", get: async () => new Blob(["x"]) }, runQuery: async () => isClosed });
  expect(await storageUrl(asAction(true), storage_id)).toBeNull();
  expect(await storageBlob(asAction(true), storage_id)).toBeNull();
  expect(await storageUrl(asAction(false), storage_id)).toBe("address");
  expect(await storageUrl({ storage: { getUrl: async () => "address" } }, storage_id)).toBeNull();
  expect(await t.query(internal.closedPictures.isClosed, { storage_id })).toBe(true);
});

test("a closed id handed to a function that takes one comes back as no address, whatever row then names it", async () => {
  const { storage_id } = (await rowOf(await picture()))!;
  const { user_id } = ada;
  const api_token = ada.token;
  const signedIn = t.withIdentity({ subject: `${user_id}|session` });
  const sha256 = Buffer.from(await crypto.subtle.digest("SHA-256", PNG)).toString("hex");
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    await db.insert("data_folders", { user_id, path: "~/data", bytes: 0, files: 0, created_at: 1, updated_at: 1 });
    await db.insert("vault_notes", { user_id, device_id: "d", vault_id: "v", vault_name: "V", path: "a.md", title: "A", mtime: 1, size: 1, content_hash: "0", tags: [], links: [], heading_count: 0, body_storage_id: storage_id, updated_at: 1 });
    const message = await db.insert("messages", { conversation_id: session, role: "user", content: "look", timestamp: 5, images: [{ media_type: "image/png", storage_id }] });
    await db.insert("conversation_images", { conversation_id: session, image_key: storage_id, storage_id, message_id: message, seq: 0, timestamp: 5 });
    const recording = await db.insert("transcripts", { room_key: `rec:${user_id}`, team_id: team, started_by: user_id, started_at: 1, ended_at: 2, status: "ended", participants: [], routes: [], recording_storage_id: storage_id });
    return { recording };
  });

  // A synced file.
  await t.mutation(api.dataSync.commit, { api_token, changes: [{ folder: "~/data", rel: "x.png", sha256, size: PNG.length, mtime: 1, deleted: false, storage_id }] });
  const synced = await t.query(api.dataSync.changes, { api_token, since: 0 });
  expect(synced.rows.map((r) => r.url)).toEqual([null]);
  // A shared kit item's archive.
  const kit = await t.mutation(api.teamKit.publishKitItem, { api_token, kind: "skill", name: "probe", folder_hash: "a".repeat(64), storage_id, files: [{ path: "SKILL.md", size: 1, executable: false }], main_body: "Words" });
  expect(kit.status).toBe("created");
  expect((await t.query(api.teamKit.getKitVersion, { api_token, slug: (kit as any).slug }))!.download_url).toBeNull();
  // A mirrored note, a recording's audio, a message's picture and what is made of it.
  expect(((await signedIn.query(api.vaultMirror.webGetNote, { vault_id: "v", path: "a.md" })) as any).body_url).toBeNull();
  expect((await t.query(internal.voiceprints.forEnrollment, { user_id, transcript_id: ids.recording } as any))!.audio_url).toBeNull();
  await t.run(async (ctx) => {
    expect(await sessionImages(ctx, session, { since: 0, max: 10 })).toEqual([]);
    expect(await latestImagePreviewUrl(ctx, [{ images: [{ storage_id }] }])).toBeUndefined();
    expect(await verifiedEchoImages(ctx, `[Image /tmp/codecast/images/${storage_id}.png]`)).toEqual([]);
  });
});

test("an open picture from today keeps its address, and closing one opens nothing of the other", async () => {
  const made = await (await t.fetch("/cli/images/upload", { method: "POST", headers: { Authorization: "Bearer " + ada.token, "Content-Type": "image/png" }, body: PNG })).json();
  await picture();
  expect(await t.query(api.images.getImageUrl, { storageId: made.storageId, api_token: stranger.token })).toBe(made.url);
});

test("only the uploader removes it, and deleting the account removes the rest", async () => {
  const [first, second] = [await picture(), await picture()];
  const { storage_id } = (await rowOf(first))!;
  const remove = async (as: Person, token: string) => (await t.fetch(CLOSED_PICTURE_REMOVE_PATH, { method: "POST", body: JSON.stringify({ api_token: as.token, token }) })).json();
  const refusal = await remove(mate, first);
  expect(refusal.error).toBe((await remove(mate, "0".repeat(32))).error);
  expect(JSON.stringify(refusal)).not.toContain(storage_id);
  expect(await remove(ada, first)).toEqual({ removed: true });
  expect(await t.run((ctx) => ctx.db.system.get(storage_id))).toBeNull();
  const kept = (await rowOf(second))!.storage_id;
  await t.run(async (ctx) => { while (await purgeAccountPass(ctx, ada.user_id)); });
  expect(await t.run((ctx) => ctx.db.system.get(kept))).toBeNull();
  expect(await t.run((ctx) => ctx.db.query("closed_pictures").collect())).toEqual([]);
});

// The picture worker (infra/picture-edge) as it runs beside this backend: the
// pass comes from the query, the bytes from the stored file.
// convex-test names a stored file by its checksum in base64. Convex uses a uuid; these bytes have a checksum without a "/".
const SHOT = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const SECRET = "a made up secret";
const EDGE = "https://pictures.test/";
const realNow = Date.now, realFetch = globalThis.fetch;
const withWorker = () => {
  process.env.PICTURE_PASS_SECRET = SECRET;
  process.env.PICTURE_EDGE_URL = EDGE;
  globalThis.fetch = (async (url: string) => {
    const blob = await t.run(async (ctx) => {
      for (const row of await ctx.db.query("closed_pictures").collect()) if ((await ctx.storage.getUrl(row.storage_id)) === url) return await (await ctx.storage.get(row.storage_id))!.arrayBuffer();
      return null;
    });
    return blob ? new Response(blob) : new Response("no such file", { status: 404 });
  }) as any;
};
afterEach(() => {
  delete process.env.PICTURE_PASS_SECRET;
  delete process.env.PICTURE_EDGE_URL;
  Date.now = realNow;
  globalThis.fetch = realFetch;
});
const passFor = (token: string, as?: Person) => t.query(api.closedPictures.pass, { token, api_token: as?.token });
const good = async (token: string, as: Person) => {
  const answer = await passFor(token, as);
  if (!answer || typeof answer === "string") throw new Error(`no pass: ${answer}`);
  return answer;
};
const STORAGE_ORIGIN = "https://some-deployment.convex.cloud";
const atWorker = (p: { pass: string; reader: string }) =>
  worker.fetch(new Request(EDGE, { headers: { [PICTURE_PASS_HEADER]: p.pass, [PICTURE_READER_HEADER]: p.reader } }), { STORAGE_ORIGIN, PICTURE_PASS_SECRET: SECRET });

test("a pass opens the picture at the worker, for whoever may open it and nobody else", async () => {
  const token = await picture(SHOT);
  expect(await passFor(token, mate)).toBe("unset");
  withWorker();
  const mine = await good(token, mate);
  expect(mine.url).toBe(EDGE);
  const answer = await atWorker(mine);
  expect(answer.status).toBe(200);
  expect(new Uint8Array(await answer.arrayBuffer())).toEqual(SHOT);
  expect(answer.headers.get("content-type")).toBe("image/png");
  expect(answer.headers.get("cache-control")).toBe("private, no-store");
  expect(await t.withIdentity({ subject: `${mate.user_id}|session` }).query(api.closedPictures.pass, { token })).toMatchObject({ url: EDGE });

  expect(await passFor(token)).toBe("signed-out");
  expect(await passFor(token, { ...mate, token: "made up" })).toBe("signed-out");
  expect(await passFor(token, stranger)).toBeNull();
  expect(await passFor("f".repeat(32), mate)).toBeNull();
  expect(await passFor("no token", mate)).toBeNull();
  // One reader's pass with another's proof.
  expect((await atWorker({ pass: mine.pass, reader: (await good(token, ada)).reader })).status).toBe(404);
});

test("a withdrawn right ends with the pass: no new one at once, and the last one within its minute", async () => {
  withWorker();
  const token = await picture(SHOT);
  const held = await good(token, mate);
  await share({ is_private: true, auto_shared: false, team_visibility: "private" });
  expect(await passFor(token, mate)).toBeNull();
  expect((await atWorker(held)).status).toBe(200);
  Date.now = () => realNow() + PICTURE_PASS_MS;
  expect((await atWorker(held)).status).toBe(404);
});

test("a deleted picture is gone at the worker at once, also for a pass already out", async () => {
  withWorker();
  const token = await picture(SHOT);
  const held = await good(token, mate);
  expect((await atWorker(held)).status).toBe(200);
  await t.mutation(internal.closedPictures.remove, { api_token: ada.token, token });
  expect((await atWorker(held)).status).toBe(404);
  expect(await passFor(token, mate)).toBeNull();
  expect(await status(token, mate)).toBe(404);
});

test("the storage uuid shows in no pass", async () => {
  withWorker();
  const token = await picture(SHOT);
  const uuid = await t.run(async (ctx) => (await ctx.storage.getUrl((await ctx.db.query("closed_pictures").first())!.storage_id))!.split("/").pop()!);
  const said = await good(token, mate);
  for (const part of [said.pass, said.reader].flatMap((s) => s.split("."))) expect(atob(part.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain(uuid.slice(0, 13));
  expect(JSON.stringify(said)).not.toContain((await rowOf(token))!.storage_id);
});

test("a reader goes by pass; the checked route stands in for a worker that fails, says so in the log, and is left alone while the backend is busy", async () => {
  const token = await picture(SHOT);
  let asked: string[] = [], query: (() => Response) | null = null, edge: (() => Response) | null = null;
  const ask = async (url: string, init: RequestInit): Promise<Response> => {
    const { pathname, search } = new URL(url);
    asked.push(pathname + search);
    if (url === EDGE) return edge ? edge() : worker.fetch(new Request(url, init), { STORAGE_ORIGIN, PICTURE_PASS_SECRET: SECRET });
    if (pathname !== "/api/query") return t.fetch(pathname + search, init as any);
    return query ? query() : Response.json({ status: "success", value: await t.query(api.closedPictures.pass, JSON.parse(String(init.body)).args) });
  };
  const read = async (as: Person) => {
    asked = [];
    return [(await fetchClosedPicture(ask, { api: "https://api.test", site: "https://site.test", token, signIn: { apiToken: as.token } })).status, asked];
  };
  const route = CLOSED_PICTURE_ROUTE + token;
  const warned: string[] = [], warn = console.warn;
  console.warn = (line: string) => { if (line.startsWith("[closed picture]")) warned.push(line); };
  try {
    expect(await read(mate)).toEqual([200, ["/api/query", route]]);
    withWorker();
    expect(await read(mate)).toEqual([200, ["/api/query", "/"]]);
    expect(await read(stranger)).toEqual([404, ["/api/query"]]);
    expect(await read({ ...mate, token: "made up" })).toEqual([401, ["/api/query"]]);
    expect(warned).toEqual([]);

    // The worker is missing or has another secret.
    edge = () => new Response("Not found", { status: 404 });
    expect(await read(mate)).toEqual([200, ["/api/query", "/", `${route}?instead_of=worker-404`]]);
    edge = () => { throw new Error("no such host"); };
    expect(await read(mate)).toEqual([200, ["/api/query", "/", `${route}?instead_of=worker-unreachable`]]);
    // A server from before the pass, or one where sealing fails.
    query = () => Response.json({ status: "error", errorMessage: "Could not find public function" });
    expect(await read(mate)).toEqual([200, ["/api/query", `${route}?instead_of=pass-failed`]]);
    expect(warned.map((line) => line.split(": ")[1])).toEqual(["worker-404", "worker-unreachable", "pass-failed"]);
    expect(warned.join()).not.toContain(token);

    // The backend or its storage is busy: one more request to it helps nobody.
    query = null;
    edge = () => new Response("Try again", { status: 503 });
    expect(await read(mate)).toEqual([503, ["/api/query", "/"]]);
    for (const status of [429, 500, 503]) {
      query = () => new Response("", { status });
      expect(await read(mate)).toEqual([status, ["/api/query"]]);
    }
    query = () => { throw new Error("timed out"); };
    await expect(read(mate)).rejects.toThrow("timed out");
    expect(asked).toEqual(["/api/query"]);
  } finally {
    console.warn = warn;
  }
});
