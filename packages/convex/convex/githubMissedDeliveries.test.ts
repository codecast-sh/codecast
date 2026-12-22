// Finding failed GitHub App deliveries in GitHub's record and sending them again.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const realFetch = globalThis.fetch;
const env = { id: process.env.GITHUB_APP_ID, key: process.env.GITHUB_APP_PRIVATE_KEY };
const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  restore("GITHUB_APP_ID", env.id);
  restore("GITHUB_APP_PRIVATE_KEY", env.key);
});

// Past 2^53: the last digits are lost if it is read as a number.
const ID = 9007199254740993000n;
const at = (minute: number) => `2026-12-22T18:${String(minute).padStart(2, "0")}:00Z`;
/** Newest first, as GitHub lists them. */
const FAILED = [
  { n: 6n, guid: "late-push", minute: 50, event: "push", action: null },
  { n: 5n, guid: "running", minute: 45, event: "check_run", action: "created" },
  { n: 4n, guid: "moved", minute: 44, event: "pull_request", action: "synchronize" },
  { n: 3n, guid: "has-it", minute: 43, event: "push", action: null },
  { n: 2n, guid: "ignored", minute: 42, event: "workflow_job", action: "queued" },
  { n: 1n, guid: "opened", minute: 41, event: "pull_request", action: "opened" },
  { n: 0n, guid: "too-old", minute: 10, event: "push", action: null },
];

function world(onResend: (id: string) => Promise<number> | number = () => 202) {
  const t = convexTest(schema, allModules);
  const store = (delivery_id: string) => t.run(async (ctx) => {
    await ctx.db.insert("github_webhook_events", { delivery_id, event_type: "push", payload: "{}", processed: true, created_at: 0 } as any);
  });
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { pathname, search } = new URL(url);
    calls.push(`${init?.method} ${pathname}${search}`);
    if (init?.method === "POST") return new Response("{}", { status: await onResend(pathname.split("/")[4]) });
    const second = search.includes("cursor=2");
    const rows = (second ? FAILED.slice(4) : FAILED.slice(0, 4)).map((d) =>
      `{"id":${ID + d.n},"guid":"${d.guid}","delivered_at":"${at(d.minute)}","redelivery":false,"status":"Service Unavailable","status_code":503,"event":"${d.event}","action":${JSON.stringify(d.action)}}`);
    return new Response(`[${rows.join(",")}]`, { headers: second ? {} : { link: `<https://api.github.com/app/hook/deliveries?per_page=100&status=failure&cursor=2>; rel="next"` } });
  }) as any;
  const run = (args: Record<string, unknown> = {}) => t.action(internal.githubMissedDeliveries.run, { since: at(40), pace_ms: 1, ...args } as any) as Promise<any>;
  const posts = () => calls.filter((c) => c.startsWith("POST"));
  return { store, calls, posts, run };
}
const attempt = (n: bigint) => `POST /app/hook/deliveries/${ID + n}/attempts`;

test("by default it only counts: what failed in the window, is stored here at all, and has not arrived", async () => {
  const w = world();
  await w.store("has-it");
  expect(await w.run()).toMatchObject({
    mode: "count", pages: 2, whole_window: true, missed: 4, sendable: 2,
    by_kind: { push: 1, "check_run.created": 1, "pull_request.synchronize": 1, "pull_request.opened": 1 },
    outcomes: { "503 Service Unavailable": 6 },
  });
  expect(w.posts()).toEqual([]);
  expect(w.calls[0]).toContain("status=failure");
});

test("one: sends the oldest safe delivery and says whether it came back under its id", async () => {
  const kept = world(async () => { await kept.store("opened"); return 202; });
  await kept.store("has-it");
  expect(await kept.run({ mode: "one" })).toMatchObject({ sent: "opened", github_status: 202, id_kept: true });
  expect(kept.posts()).toEqual([attempt(1n)]);

  const renamed = world(async () => { await renamed.store("another-id"); return 202; });
  expect(await renamed.run({ mode: "one" })).toMatchObject({ sent: "opened", id_kept: false });
});

test("resend: needs the proof, sends the safe ones oldest first, and a second run sends nothing that arrived", async () => {
  const w = world(async (id) => { await w.store({ [`${ID + 1n}`]: "opened", [`${ID + 6n}`]: "late-push" }[id]!); return 202; });
  await w.store("has-it");
  await expect(w.run({ mode: "resend" })).rejects.toThrow("needs proof");
  await expect(w.run({ mode: "resend", proof: "never-came" })).rejects.toThrow("not stored");
  expect(w.posts()).toEqual([]);
  expect(await w.run({ mode: "resend", proof: "has-it" })).toMatchObject({ accepted: 2, left: 0 });
  expect(w.posts()).toEqual([attempt(1n), attempt(6n)]);
  expect(await w.run({ mode: "resend", proof: "has-it" })).toMatchObject({ accepted: 0, sendable: 0 });
});

test("resend stops at max, and at the first answer that is not 202", async () => {
  const w = world();
  await w.store("has-it");
  expect(await w.run({ mode: "resend", proof: "has-it", max: 1 })).toMatchObject({ accepted: 1, left: 1 });
  const refused = world(() => 422);
  await refused.store("has-it");
  expect(await refused.run({ mode: "resend", proof: "has-it" })).toMatchObject({ accepted: 0, stopped_at: "opened", github_status: 422 });
  expect(refused.posts()).toHaveLength(1);
});
