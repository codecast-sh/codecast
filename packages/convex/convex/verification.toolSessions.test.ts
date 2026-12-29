// A tool's own sign-in (a dev server's, `cast app as-user`'s) runs through the
// real sign-in library here: it is marked, it is over at the time on its row,
// and only the tool that made it can end it.
import { afterAll, beforeAll, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);
const HOUR = 3_600_000;
const START = Date.UTC(2030, 0, 1);

const saved = { key: process.env.JWT_PRIVATE_KEY, site: process.env.CONVEX_SITE_URL };
beforeAll(() => {
  process.env.JWT_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  process.env.CONVEX_SITE_URL = "https://site.test";
});
afterAll(() => {
  setSystemTime();
  for (const [name, value] of [["JWT_PRIVATE_KEY", saved.key], ["CONVEX_SITE_URL", saved.site]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const server = (port: number, machine = "box-1") => ({ kind: "dev_server" as const, machine, port });
const asUser = { kind: "as_user" as const, machine: "box-1" };

async function setup() {
  setSystemTime(START);
  const t = convexTest(schema, allModules);
  const user_id = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@example.test" } as any));
  const mint = (made_by?: ReturnType<typeof server> | typeof asUser) => t.action(internal.verification.mintSession, { user_id, made_by });
  const refresh = (refreshToken: string) => t.mutation(internal.auth.store, { args: { type: "refreshSession", refreshToken } }) as Promise<{ refreshToken: string } | null>;
  const sessions = () => t.run((ctx) => ctx.db.query("authSessions").collect());
  return { t, mint, refresh, sessions };
}

test("a refresh works until the session's end and is refused past it: 12 hours for a dev server, 2 for as-user", async () => {
  for (const [mark, hours] of [[server(3401), 12], [asUser, 2]] as const) {
    const { mint, refresh, sessions } = await setup();
    const minted = await mint(mark);
    expect(minted.ends_at).toBe(START + hours * HOUR);
    expect((await sessions())[0]).toMatchObject({ expirationTime: START + hours * HOUR, made_by: mark });

    setSystemTime(START + hours * HOUR - 1000);
    const next = await refresh(minted.refreshToken);
    expect(next?.refreshToken).toBeString();
    // Refreshing does not move the end.
    expect((await sessions())[0].expirationTime).toBe(START + hours * HOUR);

    setSystemTime(START + hours * HOUR + 1000);
    expect(await refresh(next!.refreshToken)).toBeNull();
    expect(await sessions()).toEqual([]);
  }
});

test("a sign-in with no mark keeps the ordinary length", async () => {
  const { mint, refresh, sessions } = await setup();
  const minted = await mint();
  expect((await sessions())[0].made_by).toBeUndefined();
  setSystemTime(START + 48 * HOUR);
  expect(await refresh(minted.refreshToken)).not.toBeNull();
});

test("a tool ends its own sessions and nobody else's, whatever ids it names", async () => {
  const { t, mint, refresh, sessions } = await setup();
  const mine = await mint(server(3401));
  const others = [await mint(server(3402)), await mint(server(3401, "box-2")), await mint(asUser), await mint()];
  const every = (await sessions()).map((s) => String(s._id));
  expect(await t.mutation(internal.verification.endToolSessions, { session_ids: [...every, "not-an-id"], made_by: server(3401) })).toEqual({ ended: 1 });
  expect((await sessions()).map((s) => String(s._id))).not.toContain(mine.session_id!);
  expect(await refresh(mine.refreshToken)).toBeNull();
  for (const other of others) expect(await refresh(other.refreshToken)).not.toBeNull();
  expect(await t.run((ctx) => ctx.db.query("authRefreshTokens").filter((q) => q.eq(q.field("sessionId"), mine.session_id as any)).collect())).toEqual([]);
});

test("every sign-in made here leaves one line with its machine, tool and account, and never a token", async () => {
  const { t, mint, sessions } = await setup();
  const minted = [await mint(server(3401)), await mint(server(3401)), await mint(server(3401, "box-2")), await mint(asUser), await mint()];
  const lines = await t.run((ctx) => ctx.db.query("access_log").collect());
  expect(lines.map((l) => l.actor_label)).toEqual(["test copy on box-1:3401", "test copy on box-1:3401", "test copy on box-2:3401", "cast app as-user on box-1", "unmarked tool on unknown machine"]);
  const every = await sessions();
  expect(lines.map((l) => l.object_id)).toEqual(every.map((s) => String(s._id)));
  for (const line of lines) expect(line).toMatchObject({ at: START, action: "sign_in", detail: `account ${every[0].userId}` });
  const written = JSON.stringify(lines);
  for (const m of minted) for (const secret of [m.token, m.refreshToken]) expect(written).not.toContain(secret);
});

test("the end of a session leaves a line that says whose it was, when it was made and ended, and by which tool, and no token", async () => {
  for (const [mark, label] of [[server(3401), "test copy on box-1:3401"], [asUser, "cast app as-user on box-1"]] as const) {
    const { t, mint, sessions } = await setup();
    const minted = await mint(mark);
    const [session] = await sessions();
    const tokenIds = (await t.run((ctx) => ctx.db.query("authRefreshTokens").collect())).map((r) => String(r._id));
    expect(tokenIds.length).toBeGreaterThan(0);
    setSystemTime(START + HOUR);
    await t.mutation(internal.verification.endToolSessions, { session_ids: [minted.session_id!], made_by: mark });

    const ends = (await t.run((ctx) => ctx.db.query("access_log").collect())).filter((l) => l.action === "sign_out");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      actor_label: label,
      object_table: "authSessions",
      object_id: minted.session_id!,
      detail: `account ${session.userId}, signed in at ${new Date(session._creationTime).toISOString()}`,
      at: START + HOUR,
    });
    for (const secret of [minted.token, minted.refreshToken, ...tokenIds]) expect(JSON.stringify(ends)).not.toContain(secret);
  }
});

test("when the line cannot be written, no session of the call is ended", async () => {
  const { t, mint, refresh, sessions } = await setup();
  const minted = [await mint(server(3401)), await mint(server(3401))];
  const last = (await sessions())[1];
  // The log takes a line for the first session and none for the second.
  await t.run((ctx) => ctx.db.insert("access_log", {
    actor_label: "test copy on box-1:3401", action: "sign_out", object_table: "authSessions", object_id: String(last._id), client: "script", at: START,
    repeat_key: `l:test copy on box-1:3401|sign_out|authSessions:${last._id}|account ${last.userId}, signed in at ${new Date(last._creationTime).toISOString()}`,
  }));
  await expect(t.mutation(internal.verification.endToolSessions, { session_ids: minted.map((m) => m.session_id!), made_by: server(3401) })).rejects.toThrow("could not be recorded");
  expect(await sessions()).toHaveLength(2);
  for (const m of minted) expect(await refresh(m.refreshToken)).not.toBeNull();
});

test("a session with no mark is refused when its id is passed in directly, and leaves no line", async () => {
  const { t, mint, refresh, sessions } = await setup();
  const minted = await mint();
  const id = String((await sessions())[0]._id);
  for (const made_by of [server(3401), asUser]) expect(await t.mutation(internal.verification.endToolSessions, { session_ids: [id], made_by })).toEqual({ ended: 0 });
  expect(await refresh(minted.refreshToken)).not.toBeNull();
  expect((await t.run((ctx) => ctx.db.query("access_log").collect())).map((l) => l.action)).toEqual(["sign_in"]);
});

test("nothing in the backend calls endToolSessions, so no cron, scheduled job or migration does", () => {
  const files = (readdirSync(import.meta.dir, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.test\.ts$/.test(f) && !f.startsWith("_generated"));
  expect(files).toContain("crons.ts");
  const code = (f: string) => readFileSync(join(import.meta.dir, f), "utf-8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
  expect(files.filter((f) => code(f).includes("endToolSessions"))).toEqual(["verification.ts"]);
  expect(code("verification.ts").split("endToolSessions")).toHaveLength(2);
});
