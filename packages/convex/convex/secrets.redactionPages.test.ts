// The Vault redaction feed at a size Convex refuses as one array, through the route the daemon calls.
import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { readPart, replyBody } from "./lib/redactionPages";
import type { FeedRef } from "./lib/secretFeed";
import { redactionValuesOf } from "@codecast/shared/contracts/secrets";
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
  expect(got).toEqual({ text: "", read: 1 });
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
  expect(await ((await redactionReply(ctx, { api_token: "x" }, request, "values", text.length)) as Response).text()).toBe(text);
  await expect(redactionReply(ctx, { api_token: "x" }, request, "values", text.length - 1)).rejects.toThrow("too long to send");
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
