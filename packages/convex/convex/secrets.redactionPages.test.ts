// The Vault redaction feed at a size Convex refuses as one array, through the route the daemon calls.
import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { readPart, replyBody } from "./lib/redactionPages";
import type { FeedRef } from "./lib/secretFeed";
import { redactionValuesOf } from "@codecast/shared/contracts/secrets";
import { loadCiphertexts } from "./secrets";
import { ANA_TOKEN, BEN_TOKEN, api, seed, useVaultTestEnv, daemonFeed } from "./secrets.testkit";

useVaultTestEnv();

/** A file of many secrets: every line under a credential's label is one (shared filePieces). */
const tokenFile = (length: number, line: (i: number) => string) => ["tokens:", ...Array.from({ length }, (_, i) => line(i))].join("\n");

test("a feed past Convex's 8,192-entry array limit reaches the daemon whole", async () => {
  const { t, as, ana, acme } = await seed();
  // A file counts a value per secret in it, so only both together pass the limit.
  const lines = 4_500;
  for (const f of ["a", "b"]) {
    const content = tokenFile(lines, (i) => `list-${f}-line-${i}-of-the-file`);
    await as(ana).action(api.secrets.create, { name: `file-${f}`, kind: "file", payload: { filename: `${f}.md`, content }, team_id: acme });
  }
  const res = await t.fetch("/cli/vault/redaction-values", { method: "POST", body: JSON.stringify({ api_token: ANA_TOKEN }) });
  expect(res.status).toBe(200);
  const feed: any = await res.json();
  expect(Object.keys(feed).sort()).toEqual(["values", "version"]);
  const got = new Set(feed.values.map((v: any) => `${v.name}:${v.value}`));
  expect(got.size).toBeGreaterThan(8_192);
  for (const f of ["a", "b"]) for (const i of [0, lines - 1]) expect(got.has(`file-${f}:list-${f}-line-${i}-of-the-file`)).toBe(true);
});

const text8 = (b: Uint8Array) => new TextDecoder().decode(b);
const items = (part: { text: string }) => (part.text ? part.text.split("\n").map((l) => JSON.parse(l)) : []);
const ref = (name: string, value_enc: string): FeedRef => ({ id: name as any, name, kind: "key", workspace: "user:x", value_enc });

test("a part stops when it is full, always moves on, and says how far it read", async () => {
  const refs = Array.from({ length: 70 }, (_, i) => ref(`key-${i}`, String(i)));
  const loads: number[] = [];
  const load = async (some: FeedRef[]) => (loads.push(some.length), some.map((r) => r.value_enc!));
  const open = async (_: FeedRef, enc: string | null) => [`invented-value-number-${enc}`];
  const names: string[] = [];
  let parts = 0;
  for (let at = 0; at < refs.length; parts++) {
    const part = await readPart(refs.slice(at), load, open, 1_000);
    expect(part.read).toBeGreaterThan(0);
    const values = items(part);
    names.push(...values.map((v: any) => v.name));
    at += part.read;
  }
  expect(parts).toBeGreaterThan(2);
  expect(names).toEqual(refs.map((r) => r.name));
  expect(Math.max(...loads)).toBeLessThanOrEqual(32);
  expect((await readPart(refs, load, open, 1)).read).toBe(1);
});

test("stored values load many to a query when small, and large ones over as many as they need, each in its place", async () => {
  const { t, ana } = await seed();
  const load = async (lengths: number[]) => {
    const values = lengths.map((n, i) => `${i}:`.padEnd(n, "x"));
    const ids = await t.run(async (ctx) => {
      const secret_id = await ctx.db.insert("secrets", { name: "holder", kind: "key", workspace: `user:${ana}` } as any).catch(() => null) ?? (await ctx.db.query("secrets").first())!._id;
      const made: any[] = [];
      for (const value_enc of values) made.push(await ctx.db.insert("secret_values", { secret_id, workspace: `user:${ana}`, value_enc } as any));
      await ctx.db.delete(made[1]);
      return made;
    });
    const sizes: number[] = [];
    const ctx = { runQuery: async (q: any, args: any) => { const got: any = await t.query(q, args); sizes.push(got.length); return got; } };
    expect(await loadCiphertexts(ctx, [{ value_enc: "inline" }, ...ids.map((value_id) => ({ value_id })), {}] as any)).toEqual(["inline", ...values.map((v, i) => (i === 1 ? null : v)), null]);
    return sizes;
  };
  expect(await load(Array(40).fill(20))).toEqual([32, 8]);
  expect((await load(Array(20).fill(700_000))).sort((a, b) => b - a)).toEqual([8, 8, 4]);
});

test("a value that no longer opens is passed over, and a kept version repeats nothing", async () => {
  const refs = [ref("gone", "0"), ref("list", "1"), ref("list", "2")];
  const part = await readPart(refs, async () => [null, "1", "2"], async (_, enc) => (enc ? ["the-line-both-versions-hold", `only-in-version-${enc}`] : []));
  expect(part.read).toBe(3);
  expect(items(part).map((v: any) => v.value)).toEqual(["the-line-both-versions-hold", "only-in-version-1", "only-in-version-2"]);
});

test("a reply is plain up to the limit and compressed past it, only for a client that reads gzip", async () => {
  const build = async (gzip: boolean, max: number) => {
    const r = replyBody(gzip, max);
    for (const s of ["[\"é", "x".repeat(50), "\u{1f511}\"]"]) r.add(s);
    const { body, ...rest } = r.end();
    const got = { ...rest, body: new Uint8Array(await new Response(body).arrayBuffer()) };
    expect(got.sent).toBe(got.body.length);
    return got;
  };
  const text = `["é${"x".repeat(50)}\u{1f511}"]`;
  const size = new TextEncoder().encode(text).length;
  for (const [gzip, max] of [[true, size], [false, 1]] as const) {
    const got = await build(gzip, max);
    expect([got.gzipped, got.bytes, text8(got.body)]).toEqual([false, size, text]);
  }
  for (const max of [1, size - 1]) {
    const got = await build(true, max);
    expect([got.gzipped, got.bytes, text8(gunzipSync(got.body))]).toEqual([true, size, text]);
  }
});

test("a list past every limit reaches the daemon whole, and an unknown token gets the refusal", async () => {
  const { t, as, ana, acme } = await seed();
  const files = 24;
  const all: string[] = [];
  for (let f = 0; f < files; f++) {
    const content = tokenFile(14_500, (i) => `invented-${i}-of-${f}-${(i * 7919 + f).toString(36)}`.padEnd(32, "-x"));
    for (const value of redactionValuesOf("file", { filename: `${f}.md`, content })) all.push(`file-${f}:${value}`);
    const made: any = await as(ana).action(api.secrets.create, { name: `file-${f}`, kind: "file", payload: { filename: `${f}.md`, content }, team_id: acme });
    expect(made.error).toBeUndefined();
  }
  const ask = (token: string, headers = {}) => t.fetch("/cli/vault/redaction-values", { method: "POST", headers, body: JSON.stringify({ api_token: token }) });
  const res = await ask(ANA_TOKEN, { "Accept-Encoding": "gzip, deflate, br, zstd" });
  expect([res.status, res.headers.get("content-encoding")]).toEqual([200, "gzip"]);
  const sent = new Uint8Array(await res.arrayBuffer());
  expect(sent.length).toBeLessThan(20 * 1024 * 1024);
  const plain = gunzipSync(sent);
  expect(plain.length).toBeGreaterThan(20 * 1024 * 1024);
  const feed = JSON.parse(text8(plain));
  // Twice the longest list seen (141,193 on 2026-12-27).
  expect(all.length).toBeGreaterThan(282_000);
  expect(feed.values).toHaveLength(all.length);
  expect(new Set(feed.values.map((v: any) => `${v.name}:${v.value}`))).toEqual(new Set(all));

  const refused = await ask("f".repeat(64));
  expect(refused.status).toBe(200);
  expect(((await refused.json()) as any).error).toMatch(/^Unauthorized/);
}, 60_000);

test("a part opens only what the person still holds, and the version sent is the plan's", async () => {
  const { t, as, ana, acme } = await seed();
  const { internal } = await import("./_generated/api");
  const make = (name: string) => as(ana).action(api.secrets.create, { name, kind: "key", payload: { value: `invented-value-of-${name}` }, team_id: acme });
  for (const name of ["stays", "deleted", "rotated"]) await make(name);
  const secrets = (internal as any).secrets;
  const plan: any = await t.action(secrets.redactionPlan, { api_token: ANA_TOKEN });
  const refs = plan.rows.flatMap(({ values, ...row }: any) => values.map((v: any) => ({ ...row, ...v })));
  // The first copy is on record before a value is opened.
  const synced = await t.run(async (ctx: any) => (await ctx.db.query("secret_events").collect()).filter((e: any) => e.kind === "redaction_sync").length);
  expect(synced).toBe(3);
  await t.run(async (ctx: any) => {
    const row = (await ctx.db.query("secrets").collect()).find((r: any) => r.name === "deleted");
    await ctx.db.delete(row._id);
  });
  await as(ana).action(api.secrets.rotate, { ref: "rotated", payload: { value: "invented-second-value-of-rotated" } });
  const part: any = await t.action(secrets.redactionPart, { user_id: plan.user_id, refs });
  expect(part.read).toBe(3);
  expect(items(part).map((v: any) => v.value).sort()).toEqual(["invented-value-of-rotated", "invented-value-of-stays"]);
  // The rotate moved the version past the plan's, so the daemon asks again.
  const now: any = await t.action(secrets.redactionPlan, { api_token: ANA_TOKEN });
  expect(now.version).not.toBe(plan.version);

  // Refs from one person's plan open nothing for someone who does not hold them.
  const mine: any = await as(ana).action(api.secrets.create, { name: "personal", kind: "key", payload: { value: "invented-personal-value" }, personal: true });
  expect(mine.error).toBeUndefined();
  const own: any = await t.action(secrets.redactionPlan, { api_token: ANA_TOKEN });
  const { values, ...row } = own.rows.find((r: any) => r.name === "personal");
  const other: any = await t.action(secrets.redactionPlan, { api_token: BEN_TOKEN });
  const got: any = await t.action(secrets.redactionPart, { user_id: other.user_id, refs: [{ ...row, ...values[0] }] });
  expect(got).toMatchObject({ text: "", read: 1 });
});

test("one part that fails fails the reply", async () => {
  const { redactionReply } = await import("./lib/redactionPages");
  let calls = 0;
  const values = Array.from({ length: 600 }, (_, i) => ({ value_enc: String(i) }));
  const ctx = {
    runAction: async (_: unknown, args: any) => {
      if (!args.refs) return { user_id: "u", version: "1", rows: [{ id: "s", name: "n", kind: "file", workspace: "w", values }] };
      if (++calls === 2) throw new Error("out of memory");
      return { text: '{"name":"n","value":"invented"}', read: args.refs.length };
    },
  };
  await expect(redactionReply(ctx, { api_token: "x" }, new Request("https://x.test", { method: "POST" }), "values")).rejects.toThrow("out of memory");
  expect(calls).toBe(2);
});

test("a reply past what the server sends is refused, never cut", async () => {
  const { redactionReply } = await import("./lib/redactionPages");
  const ctx = {
    runAction: async (_: unknown, args: any) =>
      args.refs ? { text: `{"name":"n","value":"invented-${args.refs[0].value_enc}"}`, read: 1 } : { user_id: "u", version: "1", rows: [{ id: "s", name: "n", kind: "file", workspace: "w", values: [{ value_enc: "1" }, { value_enc: "2" }] }] },
  };
  const request = new Request("https://x.test", { method: "POST" });
  const whole = await redactionReply(ctx, { api_token: "x" }, request, "values");
  const text = await (whole as Response).text();
  expect(JSON.parse(text).values).toHaveLength(2);
  expect(await ((await redactionReply(ctx, { api_token: "x" }, request, "values", { sentMax: text.length })) as Response).text()).toBe(text);
  await expect(redactionReply(ctx, { api_token: "x" }, request, "values", { sentMax: text.length - 1 })).rejects.toThrow("too long to send");
});

test("a long file's kept versions send each value once, however they fall across parts", async () => {
  const { t, as, ana, acme } = await seed();
  const { internal } = await import("./_generated/api");
  const files = 5, versions = 7;
  const want = new Set<string>();
  const content = (f: number, version: number) => tokenFile(9_000, (i) => `invented-line-${i}-of-file-${f}-${i === 4_000 ? `edit-${version}` : "as-it-was"}`);
  for (let f = 0; f < files; f++) {
    for (let version = 0; version <= versions; version++) {
      const payload = { filename: `${f}.md`, content: content(f, version) };
      for (const value of redactionValuesOf("file", payload)) want.add(`file-${f}:${value}`);
      const wrote: any = version
        ? await as(ana).action(api.secrets.rotate, { ref: `file-${f}`, payload })
        : await as(ana).action(api.secrets.create, { name: `file-${f}`, kind: "file", payload, team_id: acme });
      expect(wrote.error).toBeUndefined();
    }
  }
  // The first part stops inside an entry, with versions of it still to come.
  const plan: any = await t.action((internal as any).secrets.redactionPlan, { api_token: ANA_TOKEN });
  const refs = plan.rows.flatMap(({ values, ...row }: any) => values.map((v: any) => ({ ...row, ...v })));
  expect(refs).toHaveLength(files * (versions + 1));
  const part: any = await t.action((internal as any).secrets.redactionPart, { user_id: plan.user_id, refs });
  expect(refs[part.read].id).toBe(refs[part.read - 1].id);
  const feed = await daemonFeed(t, ANA_TOKEN);
  const got = feed.values.map((v: any) => `${v.name}:${v.value}`);
  expect(new Set(got)).toEqual(want);
  expect(got).toHaveLength(want.size);
}, 60_000);

test("repeats are dropped within one entry only, across any number of parts", async () => {
  const { redactionReply } = await import("./lib/redactionPages");
  const held: Record<string, string[]> = { a1: ["x", "y"], a2: ["x", "z"], a3: ["x", "y", "z", "w"], b1: ["x", "y"], b2: ["y", "q"] };
  const row = (id: string, refs: string[]) => ({ id, name: `name-${id}`, kind: "file", workspace: "w", values: refs.map((value_enc) => ({ value_enc })) });
  for (const size of [1, 2, 3, 5]) {
    const ctx = {
      runAction: async (_: unknown, args: any) => {
        if (!args.refs) return { user_id: "u", version: "1", rows: [row("a", ["a1", "a2", "a3"]), row("b", ["b1", "b2"])] };
        const some = args.refs.slice(0, size);
        const lines = new Set(some.flatMap((r: any) => held[r.value_enc].map((value) => JSON.stringify({ name: r.name, value }))));
        return { text: [...lines].join("\n"), read: some.length };
      },
    };
    const res = (await redactionReply(ctx, { api_token: "x" }, new Request("https://x.test", { method: "POST" }), "values")) as Response;
    const got = ((await res.json()) as any).values.map((v: any) => `${v.name}:${v.value}`);
    expect(got).toEqual(["name-a:x", "name-a:y", "name-a:z", "name-a:w", "name-b:x", "name-b:y", "name-b:q"]);
  }
});

describe("the feed as digests", () => {
  const post = (t: any, route: string, token: string) => t.fetch(`/cli/vault/${route}`, { method: "POST", body: JSON.stringify({ api_token: token }) });

  test("the digests find every value the plaintext feed holds, and carry none of it", async () => {
    const { t, as, ana, acme } = await seed();
    const { DigestMatcher } = await import("../../cli/src/digestMatcher");
    const content = tokenFile(1_500, (i) => `invented-line-${i}-${(i * 7919).toString(36)}-of-the-file`);
    await as(ana).action(api.secrets.create, { name: "list", kind: "file", payload: { filename: "l.md", content }, team_id: acme });
    const bot: any = await as(ana).action(api.secrets.create, { name: "bot", kind: "login", payload: { username: "bot", password: "invented-Pw-7731" }, sites: ["bot.example.com"], team_id: acme });
    expect(bot.error).toBeUndefined();
    await as(ana).action(api.secrets.create, { name: "mine", kind: "key", payload: { value: "invented-personal-value" }, personal: true });
    const plain = await daemonFeed(t, ANA_TOKEN);
    const body = await (await post(t, "redaction-digests", ANA_TOKEN)).text();
    const feed = JSON.parse(body);
    expect(Object.keys(feed).sort()).toEqual(["digests", "salt", "version"]);
    expect(feed.version).toBe(plain.version);
    expect(body).not.toContain("invented");
    const matcher = DigestMatcher.of(feed);
    expect(plain.values.length).toBeGreaterThan(1_500);
    // A daemon trimmed each value before it looked for it; the digests are of the trimmed one.
    for (const { name, value } of plain.values) expect(matcher.find(value.trim())[0]).toEqual({ at: 0, length: value.trim().length, name });

    // Someone else's personal value is not in theirs.
    const bens = DigestMatcher.of((await (await post(t, "redaction-digests", BEN_TOKEN)).json()) as any);
    expect(bens.find("invented-Pw-7731")).toHaveLength(1);
    expect(bens.find("invented-personal-value")).toEqual([]);
  });

  test("closed, the plaintext feed refuses with a sentence and never a 404, and the digests go on", async () => {
    const { t, as, ana, acme } = await seed();
    await as(ana).action(api.secrets.create, { name: "k", kind: "key", payload: { value: "invented-value-1" }, team_id: acme });
    process.env.VAULT_VALUES_FEED = "off";
    try {
      const res = await post(t, "redaction-values", ANA_TOKEN);
      const text = await res.text();
      expect(res.status).not.toBe(404);
      expect(JSON.parse(text).error).toContain("cast update");
      expect(text).not.toContain("invented");
      expect(((await (await post(t, "redaction-digests", ANA_TOKEN)).json()) as any).digests).toHaveLength(1);
    } finally { delete process.env.VAULT_VALUES_FEED; }
  });
});

describe("the digests in pages", () => {
  const gzipAsked = () => new Request("https://x.test", { method: "POST", headers: { "Accept-Encoding": "gzip" } });
  const jsonOf = async (res: any) => {
    if (!(res instanceof Response)) return res;
    const raw = new Uint8Array(await res.arrayBuffer());
    return { ...JSON.parse(text8(res.headers.get("content-encoding") === "gzip" ? gunzipSync(raw) : raw)), sent: raw.length };
  };
  /** One page of a person's digests from the real functions, cut after `pageMax` bytes. */
  const pageOf = async (t: any, token: string, from?: unknown, pageMax = 1) => {
    const { redactionReply } = await import("./lib/redactionPages");
    const ctx = { runAction: (fn: any, args: any) => t.action(fn, args) };
    return jsonOf(await redactionReply(ctx, { api_token: token, pages: true, from }, gzipAsked(), "digests", { pageMax }));
  };
  const key = (as: any, name: string, more: object) => as.action(api.secrets.create, { name, kind: "key", payload: { value: `invented-value-of-${name}` }, ...more });

  test("the pages together are the list sent whole, each under a salt of its own", async () => {
    const { t, as, ana, acme } = await seed();
    const { DigestMatcher } = await import("../../cli/src/digestMatcher");
    // More values than one part is offered (PART_REFS), so that a page of one part is not all.
    const names = Array.from({ length: 300 }, (_, i) => `k${i}`);
    for (const name of names) await key(as(ana), name, { team_id: acme });
    const pages: any[] = [];
    for (let from: unknown; ; from = pages.at(-1).next) {
      pages.push(await pageOf(t, ANA_TOKEN, from));
      if (pages.at(-1).next === null) break;
    }
    expect(pages.length).toBe(2);
    expect(new Set(pages.map((p) => p.salt)).size).toBe(2);
    expect(new Set(pages.map((p) => p.version)).size).toBe(1);
    const found = pages.flatMap((p) => { const m = DigestMatcher.of(p); return names.filter((n) => m.find(`invented-value-of-${n}`).some((h) => h.name === n)); });
    expect(found.sort()).toEqual([...names].sort());

    // A daemon that knows no pages is answered as ever: the whole list, and no word of a next page.
    const whole: any = await (await t.fetch("/cli/vault/redaction-digests", { method: "POST", body: JSON.stringify({ api_token: ANA_TOKEN }) })).json();
    expect(Object.keys(whole).sort()).toEqual(["digests", "salt", "version"]);
    expect(whole.digests.map((d: any) => d.name).sort()).toEqual(pages.flatMap((p) => p.digests.map((d: any) => d.name)).sort());
  }, 60_000);

  test("whatever changes between two pages, every value that stayed is in one of them, and a place opens nothing of someone else's", async () => {
    const { t, as, ana, acme } = await seed();
    const { DigestMatcher } = await import("../../cli/src/digestMatcher");
    const names = Array.from({ length: 300 }, (_, i) => `k${i}`);
    for (const name of names) await key(as(ana), name, { team_id: acme });
    await as(ana).action(api.secrets.rotate, { ref: "k0", payload: { value: "invented-second-value-of-k0" } });
    const first = await pageOf(t, ANA_TOKEN);
    const read = new Set(first.digests.map((d: any) => d.name));
    // Entries on both sides of the cut go, a kept value runs out (which moves no version), and new ones come.
    const gone = [names.find((n) => n !== "k0" && read.has(n))!, names.find((n) => n !== "k0" && !read.has(n))!];
    await t.run(async (ctx: any) => {
      for (const row of await ctx.db.query("secrets").collect()) if (gone.includes(row.name)) await ctx.db.delete(row._id);
      const kept = (await ctx.db.query("secret_versions").collect())[0];
      await ctx.db.patch(kept._id, { expires_at: Date.now() - 1 });
    });
    for (const n of ["new1", "new2", "new3"]) await key(as(ana), n, { team_id: acme });
    const second = await pageOf(t, ANA_TOKEN, first.next);
    expect(second.next).toBe(null);
    const matchers = [first, second].map((p) => DigestMatcher.of(p));
    const held = (n: string, value = `invented-value-of-${n}`) => matchers.some((m) => m.find(value).some((h) => h.name === n));
    for (const n of names) if (n !== "k0" && !gone.includes(n)) expect([n, held(n)]).toEqual([n, true]);
    expect(held("k0", "invented-second-value-of-k0")).toBe(true);
    // The page opens its own part only, and the version has moved on for the daemon's next poll.
    expect(second.digests.length).toBeLessThan(60);
    expect(second.version).not.toBe(first.version);

    await key(as(ana), "mine", { personal: true });
    for (const from of [first.next, "", "0"]) {
      const bens = await pageOf(t, BEN_TOKEN, from, 1e9);
      expect(bens.digests.map((d: any) => d.name)).not.toContain("mine");
      expect(DigestMatcher.of(bens).find("invented-value-of-mine")).toEqual([]);
    }
    expect((await pageOf(t, ANA_TOKEN, { at: 1 })).error).toContain("place");
  }, 60_000);

  test("a list past what one reply may carry is refused whole and loads in pages", async () => {
    const { redactionReply } = await import("./lib/redactionPages");
    let refs = 14;
    // Random, as digests are: about 2 MB of each part is left after compression.
    const text = (n: number) => JSON.stringify({ name: `n${n}`, value: Buffer.from(crypto.getRandomValues(new Uint8Array(65_536))).toString("base64") });
    const part = (n: string) => Array.from({ length: 32 }, () => text(Number(n))).join("\n");
    const ctx = {
      runAction: async (_: unknown, args: any) =>
        args.refs ? { text: part(args.refs[0].value_enc), read: 1 } : { user_id: "u", version: "1", rows: Array.from({ length: refs }, (_, i) => ({ id: `s${10 + i}`, name: `n${i}`, kind: "file", workspace: "w", values: [{ value_enc: String(i) }] })) },
    };
    await expect(redactionReply(ctx, { api_token: "x" }, gzipAsked(), "digests")).rejects.toThrow("too long to send");
    const pages: any[] = [];
    for (let from: unknown; ; from = pages.at(-1).next) {
      pages.push(await jsonOf(await redactionReply(ctx, { api_token: "x", pages: true, from }, gzipAsked(), "digests")));
      if (pages.at(-1).next === null) break;
    }
    expect(pages.length).toBe(2);
    for (const p of pages) expect(p.sent).toBeLessThan(20 * 1024 * 1024);
    expect(pages.reduce((n, p) => n + p.sent, 0)).toBeGreaterThan(20 * 1024 * 1024);
    expect(pages.flatMap((p) => p.digests.map((d: any) => d.name))).toEqual(Array.from({ length: refs * 32 }, (_, i) => `n${Math.floor(i / 32)}`));

    // The list as it was on 2027-01-02, 15.6 MB, is still one page.
    refs = 7;
    const today = await jsonOf(await redactionReply(ctx, { api_token: "x", pages: true }, gzipAsked(), "digests"));
    expect(today.sent).toBeGreaterThan(15_000_000);
    expect([today.next, today.digests.length]).toEqual([null, refs * 32]);
  }, 60_000);

  test.each([["gzip", 7, 16], ["plain", 5, 12]] as const)("a %s page just short of its end leaves a part too large for it to the next page", async (how, before, pageEnd) => {
    const { redactionReply } = await import("./lib/redactionPages");
    const MIB = 1024 * 1024;
    const wire = how === "gzip" ? 0.785 : 1; // what of random base64 is left to send
    const line = (n: number, bytes: number) => JSON.stringify({ name: `n${n}`, value: Buffer.from(crypto.getRandomValues(new Uint8Array(Math.round((bytes / wire) * 0.75)))).toString("base64") });
    // Filled to just under where a page asks for no more, then parts as large as a dense file's.
    const sizes = [...Array(before).fill(((pageEnd - 0.3) * MIB) / before), 8.5 * MIB, 8.5 * MIB, 1000];
    const ctx = {
      runAction: async (_: unknown, args: any) =>
        args.refs
          ? { text: Array.from({ length: 64 }, () => line(Number(args.refs[0].value_enc), sizes[args.refs[0].value_enc]! / 64)).join("\n"), read: 1 }
          : { user_id: "u", version: "1", rows: sizes.map((_, i) => ({ id: `s${10 + i}`, name: `n${i}`, kind: "file", workspace: "w", values: [{ value_enc: String(i) }] })) },
    };
    const request = () => (how === "gzip" ? gzipAsked() : new Request("https://x.test", { method: "POST" }));
    const pages: any[] = [];
    for (let from: unknown; ; from = pages.at(-1).next) {
      pages.push(await jsonOf(await redactionReply(ctx, { api_token: "x", pages: true, from }, request(), "digests")));
      if (pages.at(-1).next === null) break;
    }
    expect(pages[0].sent).toBeGreaterThan((pageEnd - 1) * MIB);
    expect(pages[0].sent).toBeLessThan(pageEnd * MIB);
    for (const p of pages) expect(p.sent).toBeLessThan(20 * MIB);
    // Every value once, in order, none lost or repeated at a cut.
    expect(pages.flatMap((p) => p.digests.map((d: any) => d.name))).toEqual(sizes.flatMap((_, i) => Array(64).fill(`n${i}`)));
  }, 60_000);

  test("a page filled to the last byte still has room for its end", async () => {
    const { redactionReply } = await import("./lib/redactionPages");
    const ctx = {
      runAction: async (_: unknown, args: any) =>
        args.refs ? { text: JSON.stringify({ name: "n", value: "x".repeat(40) }), read: 1 } : { user_id: "u", version: "1", rows: Array.from({ length: 30 }, (_, i) => ({ id: `s${10 + i}`, name: "n", kind: "file", workspace: "w", values: [{ value_enc: String(i) }] })) },
    };
    for (let sentMax = 1_000; sentMax < 1_070; sentMax++) {
      let [from, count] = [undefined as string | undefined, 0];
      do {
        const page = await jsonOf(await redactionReply(ctx, { api_token: "x", pages: true, from }, new Request("https://x.test", { method: "POST" }), "digests", { sentMax }));
        expect(page.sent).toBeLessThanOrEqual(sentMax);
        count += page.digests.length;
        from = page.next;
      } while (from);
      expect(count).toBe(30);
    }
  });

  test("the reply's header names steps and times, never a secret", async () => {
    const { t, as, ana, acme } = await seed();
    await key(as(ana), "quite-a-name", { team_id: acme });
    const res = await t.fetch("/cli/vault/redaction-digests", { method: "POST", body: JSON.stringify({ api_token: ANA_TOKEN }) });
    expect(res.headers.get("server-timing")).toMatch(/^plan;dur=\d+, parts;dur=\d+;desc="1 of 1 refs", access;dur=\d+, load;dur=\d+, open;dur=\d+$/);
  });
});
