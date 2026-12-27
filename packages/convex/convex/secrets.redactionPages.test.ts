// The Vault redaction feed at a size Convex refuses as one array, through the route the daemon calls.
import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { readPart, replyBody } from "./lib/redactionPages";
import type { FeedRef } from "./lib/secretFeed";
import { ANA_TOKEN, BEN_TOKEN, api, seed, useVaultTestEnv } from "./secrets.testkit";

useVaultTestEnv();

test("a feed past Convex's 8,192-entry array limit reaches the daemon whole", async () => {
  const { t, as, ana, acme } = await seed();
  // A file counts a value per one-word line and per chunk of its text: about 6,000 each here, so only both together pass the limit.
  const lines = 4_500;
  for (const f of ["a", "b"]) {
    const content = Array.from({ length: lines }, (_, i) => `list-${f}-line-${i}-of-the-file`).join("\n");
    await as(ana).action(api.secrets.create, { name: `file-${f}`, kind: "file", payload: { filename: `${f}.md`, content }, team_id: acme });
  }
  // convex-test does not enforce the limit, so the action's own arrays are measured.
  const longest = (x: unknown): number => {
    if (!x || typeof x !== "object") return 0;
    return Object.values(x).reduce((most: number, y) => Math.max(most, longest(y)), Array.isArray(x) ? x.length : 0);
  };
  expect(longest(await t.action(api.secrets.redactionValues, { api_token: ANA_TOKEN }))).toBeLessThanOrEqual(8_192);

  const res = await t.fetch("/cli/vault/redaction-values", { method: "POST", body: JSON.stringify({ api_token: ANA_TOKEN }) });
  expect(res.status).toBe(200);
  const feed: any = await res.json();
  expect(Object.keys(feed).sort()).toEqual(["values", "version"]);
  const got = new Set(feed.values.map((v: any) => `${v.name}:${v.value}`));
  expect(got.size).toBeGreaterThan(8_192);
  for (const f of ["a", "b"]) for (const i of [0, lines - 1]) expect(got.has(`file-${f}:list-${f}-line-${i}-of-the-file`)).toBe(true);
});

const text8 = (b: Uint8Array) => new TextDecoder().decode(b);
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
    const values = JSON.parse(`[${part.text}]`);
    expect(values).toHaveLength(part.count);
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
  expect(JSON.parse(`[${part.text}]`).map((v: any) => v.value)).toEqual(["the-line-both-versions-hold", "only-in-version-1", "only-in-version-2"]);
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
  const files = 18;
  for (let f = 0; f < files; f++) {
    const content = Array.from({ length: 9_000 }, (_, i) => `invented-line-${i}-of-file-${f}-${(i * 7919 + f).toString(36)}-with-some-text`).join("\n");
    await as(ana).action(api.secrets.create, { name: `file-${f}`, kind: "file", payload: { filename: `${f}.md`, content }, team_id: acme });
  }
  const ask = (token: string, headers = {}) => t.fetch("/cli/vault/redaction-values", { method: "POST", headers, body: JSON.stringify({ api_token: token }) });
  const res = await ask(ANA_TOKEN, { "Accept-Encoding": "gzip, deflate, br, zstd" });
  expect([res.status, res.headers.get("content-encoding")]).toEqual([200, "gzip"]);
  const sent = new Uint8Array(await res.arrayBuffer());
  expect(sent.length).toBeLessThan(20 * 1024 * 1024);
  const plain = gunzipSync(sent);
  expect(plain.length).toBeGreaterThan(20 * 1024 * 1024);
  const feed = JSON.parse(text8(plain));
  const whole: any = await t.action(api.secrets.redactionValues, { api_token: ANA_TOKEN });
  const all = [whole.values, ...whole.more].flat();
  // Twice the longest list seen (141,193 on 2026-12-27).
  expect(all.length).toBeGreaterThan(282_000);
  expect(feed.version).toBe(whole.version);
  expect(feed.values).toHaveLength(all.length);
  expect(new Set(feed.values.map((v: any) => `${v.name}:${v.value}`))).toEqual(new Set(all.map((v: any) => `${v.name}:${v.value}`)));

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
  expect(JSON.parse(`[${part.text}]`).map((v: any) => v.value).sort()).toEqual(["invented-value-of-rotated", "invented-value-of-stays"]);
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
  expect(got).toEqual({ text: "", count: 0, read: 1 });
});

test("one part that fails fails the reply", async () => {
  const { redactionReply } = await import("./lib/redactionPages");
  let calls = 0;
  const values = Array.from({ length: 600 }, (_, i) => ({ value_enc: String(i) }));
  const ctx = {
    runAction: async (_: unknown, args: any) => {
      if (!args.refs) return { user_id: "u", version: "1", rows: [{ id: "s", name: "n", kind: "file", workspace: "w", values }] };
      if (++calls === 2) throw new Error("out of memory");
      return { text: '{"name":"n","value":"invented"}', count: 1, read: args.refs.length };
    },
  };
  await expect(redactionReply(ctx, { api_token: "x" }, new Request("https://x.test", { method: "POST" }))).rejects.toThrow("out of memory");
  expect(calls).toBe(2);
});

test("a reply past what the server sends is refused, never cut", async () => {
  const { redactionReply } = await import("./lib/redactionPages");
  const ctx = {
    runAction: async (_: unknown, args: any) =>
      args.refs ? { text: '{"name":"n","value":"invented"}', count: 1, read: 1 } : { user_id: "u", version: "1", rows: [{ id: "s", name: "n", kind: "file", workspace: "w", values: [{ value_enc: "1" }, { value_enc: "2" }] }] },
  };
  const request = new Request("https://x.test", { method: "POST" });
  const whole = await redactionReply(ctx, { api_token: "x" }, request);
  const text = await (whole as Response).text();
  expect(JSON.parse(text).values).toHaveLength(2);
  expect(await ((await redactionReply(ctx, { api_token: "x" }, request, text.length)) as Response).text()).toBe(text);
  await expect(redactionReply(ctx, { api_token: "x" }, request, text.length - 1)).rejects.toThrow("too long to send");
});
