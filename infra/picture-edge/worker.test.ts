import { afterEach, beforeEach, expect, test } from "bun:test";
import { PICTURE_PASS_HEADER, PICTURE_PASS_MS, PICTURE_READER_HEADER, sealPicturePass } from "../../packages/shared/contracts/picturePass";
import worker from "./worker";

const FILE = "0f0e0d0c-1111-4222-8333-444455556666";
const NOW = 1_800_000_000_000;
const env = { STORAGE_ORIGIN: "https://storage.test", PICTURE_PASS_SECRET: "now", PICTURE_PASS_SECRET_PREVIOUS: "before" };
const real = { fetch: globalThis.fetch, now: Date.now };
const logs = ["log", "info", "warn", "error", "debug"] as const;
const realLogs = logs.map((name) => console[name]);
let now: number, asked: Array<{ url: string; init: RequestInit }>, logged: number, stored: () => Response;

beforeEach(() => {
  now = NOW; asked = []; logged = 0;
  stored = () => new Response("bytes", { headers: { "Cache-Control": "public, max-age=31536000, immutable", "Content-Type": "text/html", "Content-Length": "5", "X-From-Storage": FILE } });
  Date.now = () => now;
  globalThis.fetch = (async (url: string, init: RequestInit) => { asked.push({ url, init }); return stored(); }) as any;
  for (const name of logs) console[name] = () => { logged++; };
});
afterEach(() => {
  globalThis.fetch = real.fetch; Date.now = real.now;
  logs.forEach((name, i) => { console[name] = realLogs[i]; });
});

const seal = (over: Partial<{ file: string; type: string; userId: string; now: number }> = {}, secret = "now") => sealPicturePass(secret, { file: FILE, type: "image/png", userId: "ada", now: NOW, ...over });
const read = (pass?: string, reader?: string, on = env as any, method = "GET") =>
  worker.fetch(new Request("https://pictures.test/", { method, headers: { ...(pass ? { [PICTURE_PASS_HEADER]: pass } : {}), ...(reader ? { [PICTURE_READER_HEADER]: reader } : {}) } }), on);
const whole = async (res: Response) => ({ status: res.status, headers: [...res.headers], body: await res.text() });

test("a good pass gets the bytes from the storage address alone, and nothing of the storage answer but them", async () => {
  const { pass, reader } = await seal();
  const res = await read(pass, reader);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("x-from-storage")).toBeNull();
  expect(await res.text()).toBe("bytes");
  expect(asked).toEqual([{ url: `https://storage.test/api/storage/${FILE}`, init: { redirect: "manual", cache: "no-store" } }]);
  expect(logged).toBe(0);
});

test("missing, old, changed, foreign and mismatched passes, a deleted file and a redirect answer the same, byte for byte", async () => {
  const mine = await seal(), theirs = await seal({ userId: "zed" });
  const other = (s: string, at: number) => s.slice(0, at) + (s[at] === "A" ? "B" : "A") + s.slice(at + 1);
  const plain = await whole(await read());
  expect(plain).toMatchObject({ status: 404, body: "Not found" });

  const refused = [
    await read(mine.pass), await read(undefined, mine.reader), await read("nonsense", mine.reader),
    await read(mine.pass, theirs.reader), await read(theirs.pass, mine.reader), await read(mine.pass, mine.reader.slice(0, -1)),
    await read(other(mine.pass, 2), mine.reader), await read(other(mine.pass, 40), mine.reader), await read(other(mine.pass, mine.pass.length - 5), mine.reader),
    ...await Promise.all([seal({}, "someone else's"), seal({ file: "../../version" }), seal({ type: "text/html" })].map(async (p) => { const q = await p; return read(q.pass, q.reader); })),
    await read(mine.pass, mine.reader, { STORAGE_ORIGIN: env.STORAGE_ORIGIN }),
  ];
  now = NOW + PICTURE_PASS_MS;
  refused.push(await read(mine.pass, mine.reader));
  now = NOW;
  expect(asked).toEqual([]);

  stored = () => new Response("gone", { status: 404 });
  refused.push(await read(mine.pass, mine.reader));
  stored = () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/" } });
  refused.push(await read(mine.pass, mine.reader));
  expect(asked).toHaveLength(2);

  for (const res of refused) expect(await whole(res)).toEqual(plain);
  expect(logged).toBe(0);
});

test("a pass is good until its minute is over", async () => {
  const { pass, reader } = await seal();
  now = NOW + PICTURE_PASS_MS - 1;
  expect((await read(pass, reader)).status).toBe(200);
});

test("while the secret is being changed, passes from both open; afterwards only the new one's", async () => {
  const old = await seal({}, "before"), fresh = await seal();
  expect((await read(old.pass, old.reader)).status).toBe(200);
  expect((await read(fresh.pass, fresh.reader)).status).toBe(200);
  const after = { ...env, PICTURE_PASS_SECRET_PREVIOUS: undefined };
  expect((await read(old.pass, old.reader, after)).status).toBe(404);
  expect((await read(fresh.pass, fresh.reader, after)).status).toBe(200);
});

test("storage that is down or broken is no refusal, and says nothing about the file", async () => {
  const { pass, reader } = await seal();
  stored = () => { throw new Error(`cannot reach ${FILE}`); };
  const down = await whole(await read(pass, reader));
  for (const status of [429, 500, 503]) {
    stored = () => new Response(FILE, { status });
    expect(await whole(await read(pass, reader))).toEqual(down);
  }
  expect(down).toMatchObject({ status: 503, body: "Try again" });
  expect(logged).toBe(0);
});

test("the app may ask from its own origin with the two headers, and only read", async () => {
  const preflight = await read(undefined, undefined, env, "OPTIONS");
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-headers")).toBe(`${PICTURE_PASS_HEADER}, ${PICTURE_READER_HEADER}`);
  const { pass, reader } = await seal();
  expect((await read(pass, reader, env, "POST")).status).toBe(405);
  expect(asked).toEqual([]);
});

test("a pass shows neither the file nor the reader, and any difference inside gives another nonce", async () => {
  const a = await seal();
  for (const s of [a.pass, a.reader]) for (const part of s.split(".")) {
    const inside = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    expect(inside).not.toContain(FILE);
    expect(inside).not.toContain("ada");
  }
  // Two contents under one nonce would give both away and let anyone forge a
  // pass, so the nonce follows the whole content, also within a millisecond.
  const all = [a, ...await Promise.all([{ now: NOW + 1 }, { userId: "zed" }, { type: "image/jpeg" }, { file: FILE.replace("0f", "1f") }].map((other) => seal(other)))];
  expect(new Set(all.map((p) => p.pass.split(".")[0])).size).toBe(5);
  expect(a).toEqual(await seal());
});
