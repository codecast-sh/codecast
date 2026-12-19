import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { ownRepoIcons } from "./lib/userRepoIcons";

const TOKEN = "repo-icon-owner-token";
const STRANGER_TOKEN = "repo-icon-stranger-token";
const HASH = "0123456789abcdef";
// A remote with credentials, built at run time so the source holds no user:password URL for a secret scanner to flag.
const withCredentials = (userinfo: string, rest: string): string => `https://${userinfo}@${rest}`;

// A real PNG of the given size (a solid fill is enough to be a valid file).
function png(width: number, height: number, fill = 0): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Uint8Array): number => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = 6;
  const raw = new Uint8Array((width * 4 + 1) * height).fill(fill);
  for (let y = 0; y < height; y++) raw[y * (width * 4 + 1)] = 0;
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  return Buffer.concat(parts).toString("base64");
}

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const user = (name: string) => ctx.db.insert("users", { name });
    const owner = await user("Owner");
    const mate = await user("Mate");
    const stranger = await user("Stranger");
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" } as any);
    const other = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "o" } as any);
    for (const [user_id, team_id] of [[owner, team], [mate, team], [stranger, other]] as const) await ctx.db.insert("team_memberships", { user_id, team_id, role: "member", joined_at: now } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    await ctx.db.insert("api_tokens", { user_id: stranger, token_hash: await hashToken(STRANGER_TOKEN), name: "cli", created_at: now, last_used_at: now });
    return { owner, mate, stranger, team };
  });
  const session = (over: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("conversations", {
    user_id: ids.owner, team_id: ids.team, is_private: false, agent_type: "claude_code", session_id: `s-${Math.random()}`,
    started_at: Date.now(), updated_at: Date.now(), message_count: 1, status: "active", ...over,
  } as any));
  return { t, ...ids, session, as: (id: any) => t.withIdentity({ subject: id }) };
}

const report = (t: ReturnType<typeof convexTest>, over: Record<string, unknown> = {}) =>
  t.action(api.projects.reportRepoIcon, { api_token: TOKEN, repo_key: "github.com/acme/app", hash: HASH, png: png(64, 64), ...over });

/** Every storage object the deployment holds, as Convex describes it. */
const objects = (t: ReturnType<typeof convexTest>) => t.run((ctx: any) => ctx.db.system.query("_storage").collect()) as Promise<Array<{ _id: string; size: number; contentType?: string }>>;
/** An object's bytes, base64 (a test run's result must be a Convex value). */
const bytesOf = (t: ReturnType<typeof convexTest>, id: string) => t.run(async (ctx: any) => Buffer.from(await (await ctx.storage.get(id)).arrayBuffer()).toString("base64"));

describe("projects.reportRepoIcon", () => {
  test("stores the guess as an image object under the repo key, and a second report of it stores nothing", async () => {
    const { t, as, owner } = await world();
    expect(await report(t)).toEqual({ stored: true });
    expect(await report(t)).toEqual({ stored: false });
    expect(await t.run((ctx) => ctx.db.query("user_repo_icons").collect())).toHaveLength(1);
    const held = await objects(t);
    expect(held).toHaveLength(1);
    expect(await t.run(async (ctx: any) => (await ctx.storage.get(held[0]._id)).type)).toBe("image/png");
    expect(await bytesOf(t, held[0]._id)).toBe(png(64, 64));
    const rows = await as(owner).query(api.projects.listRepoIcons, {});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repo_key: "github.com/acme/app", client_key: `${owner}|github.com/acme/app`, choice: "guess", has_guess: true, guess_image: held[0]._id });
    // The wire row names the object and never carries the bytes.
    expect(JSON.stringify(rows[0])).not.toContain(png(64, 64).slice(0, 40));
    expect(rows[0]).not.toHaveProperty("png");
  });
  test("a new image replaces the guess and deletes the old object, the same image stores nothing", async () => {
    const { t, as, owner } = await world();
    await report(t);
    const [first] = await objects(t);
    expect(await report(t)).toEqual({ stored: false });
    expect(await objects(t)).toHaveLength(1);
    expect(await report(t, { hash: "fedcba9876543210", png: png(32, 32, 9) })).toEqual({ stored: true });
    const held = await objects(t);
    expect(held).toHaveLength(1);
    expect(held[0]._id).not.toBe(first._id);
    expect(await bytesOf(t, held[0]._id)).toBe(png(32, 32, 9));
    expect((await as(owner).query(api.projects.listRepoIcons, {}))[0].guess_image).toBe(held[0]._id);
  });
  test("the same hash stores no object even when the image bytes differ", async () => {
    const { t } = await world();
    await report(t);
    expect(await report(t, { png: png(48, 48, 3) })).toEqual({ stored: false });
    expect(await objects(t)).toHaveLength(1);
  });
  test("the action asks before it stores: the gate says whether the row already holds the hash", async () => {
    const { t, owner } = await world();
    const gate = (hash: string, api_token = TOKEN) => t.query(internal.projects.repoIconGate, { api_token, repo_key: "github.com/acme/app", hash });
    expect(await gate(HASH)).toEqual({ userId: owner, current: false });
    await report(t);
    expect(await gate(HASH)).toEqual({ userId: owner, current: true });
    expect(await gate("fedcba9876543210")).toEqual({ userId: owner, current: false });
    // Another user's token never reads the owner's row.
    expect(await gate(HASH, STRANGER_TOKEN)).toMatchObject({ current: false });
    expect(await gate(HASH, "nope")).toBeNull();
  });
  test("a row at the cap takes no more, and leaves no object behind", async () => {
    const { t, owner } = await world();
    await t.run(async (ctx) => {
      for (let i = 0; i < 500; i++) await ctx.db.insert("user_repo_icons", { user_id: owner, repo_key: `github.com/acme/r${i}`, updated_at: 1 });
    });
    expect(await report(t)).toEqual({ stored: false });
    expect(await objects(t)).toHaveLength(0);
  });
  test("a pick at the cap makes no new row, and a repo already held still takes one", async () => {
    const { t, owner, as } = await world();
    await t.run(async (ctx) => {
      for (let i = 0; i < 500; i++) await ctx.db.insert("user_repo_icons", { user_id: owner, repo_key: `github.com/acme/r${i}`, updated_at: 1 });
    });
    const me = as(owner);
    await expect(me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "letter" })).rejects.toThrow(/at most 500/);
    await me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/r7", choice: "letter" });
    const rows = await t.run((ctx) => ctx.db.query("user_repo_icons").collect());
    expect(rows).toHaveLength(500);
    expect(rows.find((r) => r.repo_key === "github.com/acme/r7")?.choice).toBe("letter");
  });
  test("refuses a bad token, a key that is no repo key, a non-PNG, a big image and a bad hash", async () => {
    const { t } = await world();
    await expect(report(t, { api_token: "nope" })).rejects.toThrow(/Unauthorized/);
    await expect(report(t, { repo_key: "/srv/git/app.git" })).rejects.toThrow(/no repository/);
    await expect(report(t, { png: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'></svg>").toString("base64") })).rejects.toThrow(/PNG/);
    await expect(report(t, { png: png(65, 64) })).rejects.toThrow(/pixels/);
    await expect(report(t, { png: "A".repeat(40_000) })).rejects.toThrow(/KB/);
    await expect(report(t, { hash: "not a hash" })).rejects.toThrow(/hash/);
    expect(await objects(t)).toEqual([]);
  });
  test("a repo key must be exactly what the normalizer makes: a remote, a sign-in or another spelling is refused and nothing is stored", async () => {
    const { t } = await world();
    const secret = "ghp_secret";
    const keys = [
      "git@github.com:acme/app.git",
      "https://github.com/acme/app",
      withCredentials(["x-access-token", secret].join(":"), "github.com/acme/app.git"),
      `ssh://${["user", secret].join(":")}@github.com/acme/app`,
      `${["user", secret].join(":")}@github.com:acme/app`,
      // What the scp parse once made of a sign-in: a key with the user as its host.
      `user/${secret}@github.com:acme/app`,
      `github.com/acme/app?access_token=${secret}`,
      `github.com/acme/app@${secret}`,
      "GitHub.com/acme/app",
      "github.com/acme/app.git",
      "github.com/acme/app/",
      "github.com",
      "",
    ];
    for (const repo_key of keys) await expect(report(t, { repo_key })).rejects.toThrow(/no repository/);
    expect(await t.run((ctx) => ctx.db.query("user_repo_icons").collect())).toEqual([]);
    expect(await objects(t)).toEqual([]);
  });
  test("a report no longer takes a remote: an old daemon's remote_url is refused by the validator, not read", async () => {
    const { t } = await world();
    await expect(t.action(api.projects.reportRepoIcon, { api_token: TOKEN, remote_url: "https://github.com/acme/app", hash: HASH, png: png(8, 8) } as any)).rejects.toThrow();
    expect(await t.run((ctx) => ctx.db.query("user_repo_icons").collect())).toEqual([]);
  });
});

describe("a guess never beats a choice", () => {
  test("the letter tile and a pick survive any later guess, and going back to guess shows it", async () => {
    const { t, as, owner } = await world();
    await report(t);
    const me = as(owner);
    await me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "letter" });
    await report(t, { hash: "1111111111111111", png: png(16, 16, 5) });
    let [row] = await me.query(api.projects.listRepoIcons, {});
    expect(row.choice).toBe("letter");
    expect(row.guess_image).toBeUndefined();
    expect(row.has_guess).toBe(true);
    await me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "emoji:🚀" });
    await report(t, { hash: "2222222222222222", png: png(20, 20, 7) });
    [row] = await me.query(api.projects.listRepoIcons, {});
    expect(row.choice).toBe("emoji:🚀");
    expect(row.guess_image).toBeUndefined();
    // The guess behind the pick was replaced by the newer one, and the old object went with it.
    const [held] = await objects(t);
    expect(await objects(t)).toHaveLength(1);
    expect(await bytesOf(t, held._id)).toBe(png(20, 20, 7));
    await me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "guess" });
    [row] = await me.query(api.projects.listRepoIcons, {});
    expect(row).toMatchObject({ choice: "guess", guess_image: held._id });
  });
  test("a choice made before any guess survives the first guess", async () => {
    const { t, as, owner } = await world();
    await as(owner).mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "glyph:star" });
    await report(t);
    expect((await as(owner).query(api.projects.listRepoIcons, {}))[0]).toMatchObject({ choice: "glyph:star" });
  });
  test("going back to guess with none held draws nothing, and the row stays harmless", async () => {
    const { t, as, owner } = await world();
    await as(owner).mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "letter" });
    await as(owner).mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "guess" });
    const [row] = await as(owner).query(api.projects.listRepoIcons, {});
    expect(row).toMatchObject({ choice: "guess" });
    expect(row.guess_image).toBeUndefined();
    expect(row.has_guess).toBeUndefined();
  });
});

describe("projects.setRepoIcon", () => {
  test("refuses anything that is not an icon, a bad key, and a signed-out caller", async () => {
    const { t, as, owner } = await world();
    for (const choice of ["", "none", "glyph:fire", "<svg/>", "data:image/svg+xml;base64,AAAA", "img:not-an-id"]) {
      await expect(as(owner).mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice })).rejects.toThrow();
    }
    for (const repo_key of ["", "GitHub.com/Acme/App", "git@github.com:acme/app", "x"]) {
      await expect(as(owner).mutation(api.projects.setRepoIcon, { repo_key, choice: "letter" })).rejects.toThrow(/not a repo/);
    }
    await expect(t.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "letter" })).rejects.toThrow(/Unauthorized/);
    expect(await t.run((ctx) => ctx.db.query("user_repo_icons").collect())).toEqual([]);
  });
  test("an uploaded image must be a small raster object the server holds", async () => {
    const { t, as, owner } = await world();
    const upload = (bytes: number, type: string) => t.run(async (ctx: any) => {
      const id = await ctx.storage.store(new Blob([new Uint8Array(bytes)], { type }));
      await ctx.db.patch(id, { contentType: type });
      return String(id);
    });
    const me = as(owner);
    await me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: `img:${await upload(100, "image/png")}` });
    await expect(me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: `img:${await upload(100, "image/svg+xml")}` })).rejects.toThrow(/PNG, JPEG/);
    await expect(me.mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: `img:${await upload(300 * 1024, "image/png")}` })).rejects.toThrow(/under/);
  });
  test("a teammate's choice is their own row and never changes yours", async () => {
    const { t, as, owner, mate, session } = await world();
    await session({ git_remote_url: "https://github.com/acme/app" });
    await report(t);
    await as(mate).mutation(api.projects.setRepoIcon, { repo_key: "github.com/acme/app", choice: "letter" });
    expect(await as(owner).query(api.projects.listRepoIcons, {})).toMatchObject([{ user_id: owner, choice: "guess", has_guess: true }]);
    expect(await as(mate).query(api.projects.listRepoIcons, {})).toMatchObject([{ user_id: mate, choice: "letter" }]);
  });
});

describe("who can read a repo icon", () => {
  test("the owner sees their own, with no session needed", async () => {
    const { t, as, owner } = await world();
    await report(t);
    expect(await as(owner).query(api.projects.listRepoIcons, {})).toHaveLength(1);
  });
  test("a teammate sees none of the owner's rows, even with sessions of the owner's in that very repo", async () => {
    const { t, as, mate, session } = await world();
    await report(t);
    for (let i = 0; i < 5; i++) await session({ git_remote_url: "ssh://git@github.com/acme/app.git" });
    expect(await as(mate).query(api.projects.listRepoIcons, {})).toEqual([]);
  });
  test("a teammate with no session of the owner's in that repo sees nothing either", async () => {
    const { t, as, mate, session } = await world();
    await report(t);
    await session({ git_remote_url: "https://github.com/acme/other" });
    expect(await as(mate).query(api.projects.listRepoIcons, {})).toEqual([]);
  });
  test("a stranger on another team sees nothing, even with the session's team routing", async () => {
    const { t, as, stranger, session } = await world();
    await report(t);
    await session({ git_remote_url: "https://github.com/acme/app" });
    expect(await as(stranger).query(api.projects.listRepoIcons, {})).toEqual([]);
  });
  test("a signed-out caller sees nothing", async () => {
    const { t } = await world();
    await report(t);
    expect(await t.query(api.projects.listRepoIcons, {})).toEqual([]);
  });
  test("a stranger's own report is theirs alone", async () => {
    const { t, as, owner, stranger } = await world();
    await t.action(api.projects.reportRepoIcon, { api_token: STRANGER_TOKEN, repo_key: "github.com/acme/app", hash: HASH, png: png(8, 8) });
    expect(await as(owner).query(api.projects.listRepoIcons, {})).toEqual([]);
    expect(await as(stranger).query(api.projects.listRepoIcons, {})).toHaveLength(1);
  });
});

// The list is a live query every client subscribes to. A read of a conversation would
// subscribe it to rows that change on every message and heartbeat, so it reads its
// own index range of user_repo_icons and nothing else.
describe("the repo icon list reads no conversations", () => {
  test("it reads user_repo_icons and no other table, whoever has sessions", async () => {
    const { t, owner, mate, session } = await world();
    await report(t);
    await session({ git_remote_url: "https://github.com/acme/app" });
    for (const viewer of [owner, mate]) {
      const read = await t.run(async (ctx) => {
        const tables: string[] = [];
        const spy = { db: { query: (table: string) => (tables.push(table), (ctx.db as any).query(table)) } };
        const rows = await ownRepoIcons(spy, viewer);
        return { tables, rows: rows.length };
      });
      expect(new Set(read.tables)).toEqual(new Set(["user_repo_icons"]));
      expect(read.rows).toBe(viewer === owner ? 1 : 0);
    }
  });
  test("the query handler asks for nothing else", () => {
    const source = readFileSync(join(import.meta.dir, "projects.ts"), "utf8");
    const handler = source.slice(source.indexOf("export const listRepoIcons"), source.indexOf("export const setRepoIcon"));
    expect(handler).toContain("ownRepoIcons(ctx, userId)");
    expect(handler).not.toMatch(/conversations|conversationAccess|team_memberships|\.query\(/);
  });
});
