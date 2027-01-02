// Agent reviews end to end under convex-test (agentReviews.ts), with synthetic
// data only: a bulk start opens moments as of now, judging one queues its
// agent judge's review instead of calling a model, a machine leases it with
// both turns built from the kept body, renews and hands it back, and its
// findings file as signals under the judge. R2 and the model are stubbed at fetch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { letGo, textDeletion } from "./lib/momentText";
import { purgeReplayMoments } from "./lib/optOutMoments";
import { shareTail } from "./lib/poolLogins";
import { AGENT_FINDINGS_TURN } from "@codecast/shared/contracts/agentJudges";

const TOKEN = "r".repeat(64);
const T0 = Date.now();
const R2 = { R2_ENDPOINT: "https://acct.r2.test", REPLAYS_R2_ACCESS_KEY_ID: "k", REPLAYS_R2_SECRET_ACCESS_KEY: "s" } as const;

const REVIEWER = {
  name: "review",
  path: ".codecast/judges/review.md",
  version: "c".repeat(40),
  moment: "conversation",
  model: "claude-opus-5-5",
  max_tokens: 2000,
  projects: ["Agent Quality"],
  mode: "live" as const,
  prompt: "Review {{SUBJECT}} ({{WHO}}) as of {{NOW}}.\n<c>\n{{MOMENT}}\n</c>",
  agent: { tools: ["Bash", "Read"], cwd: "app", max_turns: 50, timeout_ms: 20 * 60_000, claude_md: "Be plain." },
};

function stubs() {
  const realFetch = globalThis.fetch;
  const prev = Object.fromEntries(Object.keys(R2).map((k) => [k, process.env[k]]));
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    install() {
      Object.assign(process.env, R2);
      globalThis.fetch = (async (url: unknown, init: any) => {
        const u = String(url);
        if (u.startsWith(R2.R2_ENDPOINT)) {
          const key = decodeURIComponent(new URL(u).pathname.split("/").slice(2).join("/"));
          const method = init?.method ?? "GET";
          if (method === "PUT") { objects.set(key, new Uint8Array(init.body)); return new Response(null, { status: 200 }); }
          if (method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
          if (method === "HEAD") return new Response(null, { status: objects.has(key) ? 200 : 404 });
          const body = objects.get(key);
          return body ? new Response(body as any, { status: 200 }) : new Response(null, { status: 404 });
        }
        // No budget is set: nothing here may reach a model.
        throw new Error(`unexpected fetch to ${u}`);
      }) as unknown as typeof fetch;
    },
    restore() {
      globalThis.fetch = realFetch;
      for (const [k, val] of Object.entries(prev)) {
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
      }
    },
  };
}

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 } as any);
    const team = await ctx.db.insert("teams", { name: "Product", created_at: T0, invite_code: "x" } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: T0 } as any);
    for (const d of ["host-1", "host-2"]) await ctx.db.insert("devices", { user_id: user, device_id: d, label: d, platform: "darwin", last_seen: T0 } as any);
    const workspace = `team:${team}`;
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace, short_id: "pr-1", title: "Agent Quality", status: "active", created_at: T0, updated_at: T0 } as any);
    const source = await ctx.db.insert("event_sources", { workspace, team_id: team, owner_user_id: user, project_id: project, short_id: "src-1", provider: "http", name: "app", promote: [], status: "active", config: { moment_storage: "codecast" }, created_at: T0, updated_at: T0 } as any);
    return { user, team, project, source, workspace };
  });
  const scope = { api_token: TOKEN, workspace: "team" as const, team_id: ids.team };
  await t.mutation(api.moments.publish, { ...scope, source: "app", device_id: "host-1", root: "/repo", extractors: [{ kind: "conversation", path: ".codecast/moments/conversation.ts", version: "b".repeat(40), quiet_ms: 5 * 60_000, timeout_ms: 30_000 }], judges: [REVIEWER] });
  const output = (subject: string) => JSON.stringify({ refs: [{ label: "contact", id: subject, table: "contacts", url: `https://app.example/c/${subject}` }], who: "Dana Reyes", blocks: [{ type: "message", direction: "in", channel: "email", at: T0 - 60_000, body: "Can we talk Tuesday?" }], review: `PAGE FOR ${subject}\n## Now\nIt is now Tuesday.` });
  const extract = async () => {
    const claims = await t.mutation(api.moments.claim, { api_token: TOKEN, device_id: "host-1", limit: 20 });
    return Promise.all(claims.map((c: any) => t.action(api.moments.complete, { api_token: TOKEN, device_id: "host-1", moment: c.moment, extractor_version: "b".repeat(40), output: output(c.input.subject) })));
  };
  return { t, ids, scope, extract };
}

const FINDINGS = JSON.stringify({ findings: [
  { what: "A promised introduction was never followed up. Dana was told on Monday someone would write.", evidence: [{ quote: "Can we talk Tuesday?", message: "m_1", run: "r_1" }], hurt: "Dana waited", severity: 7, layer: "both", cause: "The follow-up job skips threads with no match.", cause_checked: true },
  { what: "A reply went out in the wrong language. Dana writes in Spanish.", evidence: [], hurt: "Dana", severity: 5, layer: "conversation", cause: "", cause_checked: false },
] });
/** A settled review files in a scheduled action: let it start, then wait for it. */
const filing = async (t: { finishInProgressScheduledFunctions: () => Promise<void> }) => {
  await new Promise((done) => setTimeout(done, 20));
  await t.finishInProgressScheduledFunctions();
};
const transcriptGz = (review: string) => btoa(String.fromCharCode(...gzipSync(strToU8(JSON.stringify({ review, moment: "mo-1", judge: "review", model: "m", turns: [[{ kind: "text", text: "Looked." }]] })))));

describe("agent reviews", () => {
  const s = stubs();
  beforeEach(() => s.install());
  afterEach(() => void (textDeletion.on = false));
  afterEach(() => s.restore());

  test("a bulk start queues one review per subject, which a machine leases with both turns, and files what it found", async () => {
    const { t, ids, scope, extract } = await setup();
    const started = await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1", "c_2", "c_1"], batch: "b1" });
    expect(started).toMatchObject({ subjects: 2, opened: 2 });
    // Due at once: a bulk start waits out no quiet window.
    const judged = await extract();
    expect(judged.map((j: any) => j.judged)).toEqual([[{ judge: "review", status: "queued", findings: 0, filed: 0, reason: expect.stringMatching(/^rv-\d+$/), cost_usd: 0 }], [expect.objectContaining({ status: "queued" })]]);
    expect(await t.run((ctx) => ctx.db.query("judge_runs").collect())).toEqual([]);

    // Another machine of the same person may lease them; both turns come built from the kept body.
    const claimed = await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-2", slots: 5 });
    expect(claimed.map((c) => c.subject).sort()).toEqual(["c_1", "c_2"]);
    const a = claimed.find((c) => c.subject === "c_1")!;
    expect(a).toMatchObject({ subject: "c_1", source: "app", judge: { name: "review", model: "claude-opus-5-5", root: "/repo", agent: REVIEWER.agent } });
    expect(a.turns[0]).toMatch(/^Review c_1 \(Dana Reyes\) as of \d{4}-\d\d-\d\d \d\d:\d\d UTC\.\n<c>\nPAGE FOR c_1\n## Now\nIt is now Tuesday\.\n<\/c>$/);
    expect(a.turns[1]).toBe(AGENT_FINDINGS_TURN);
    expect(await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-2", slots: 5 })).toEqual([]);

    // Only the machine running it hands it back.
    await expect(t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: a.review, ok: true, findings_text: FINDINGS })).rejects.toThrow("not running on this machine");
    const done = await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-2", review: a.review, ok: true, findings_text: FINDINGS, transcript_gz: transcriptGz(a.review), account: "p1", took_ms: 300_000, turns: 30, usage: { input: 10, output: 20, cache_read: 30, cache_write: 40 }, notional_usd: 2.5 });
    expect(done).toEqual({ review: a.review, status: "done", findings: 2 });
    // A hand back sent again (its request timed out while the first was still filing) files nothing twice.
    expect(await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-2", review: a.review, ok: true, findings_text: FINDINGS }).catch((e: Error) => e.message)).toContain("not running on this machine");
    await filing(t);
    const signals = await t.run((ctx) => ctx.db.query("signals").collect());
    expect(signals.map((x) => [x.source, x.subject, x.kind, x.severity, x.judge, x.moment])).toEqual([["judge:review", "review", "prompt_miss", 7, "review", a.moment], ["judge:review", "review", "prompt_miss", 5, "review", a.moment]]);
    expect(signals[0]!.project_id).toBe(ids.project);
    expect(signals[0]!.evidence_url).toBe("https://app.example/c/c_1");
    // A bulk start reviews a whole history: its findings cannot date what they name, so none shows a fix failing.
    expect(signals.map((x) => x.happened_after)).toEqual([0, 0]);
    const [run] = await t.run((ctx) => ctx.db.query("judge_runs").collect());
    expect(run).toMatchObject({ status: "ok", findings: 2, backend: "subscription", cost_usd: 0, expectations: [] });
    expect(JSON.parse(run!.findings_json!)[0]).toMatchObject({ expectation: "review", what_happened: expect.stringContaining("introduction"), quote: "Can we talk Tuesday?", cause_checked: true });
    const row = await t.run(async (ctx) => (await ctx.db.query("agent_reviews").collect()).find((r) => r.short_id === a.review)!);
    expect(row).toMatchObject({ status: "done", batch: "b1", account: "p1", took_ms: 300_000, notional_usd: 2.5, findings: 2, filed: 2, run_id: run!._id });
    // The transcript sits beside the moment's body, and reads back whole.
    expect(row.transcript_key).toStartWith(`moments-30d/${ids.source}/reviews/${a.review}-`);
    expect(JSON.parse(strFromU8(gunzipSync(s.objects.get(row.transcript_key!)!))).turns[0][0].text).toBe("Looked.");
    const shown = await t.action(api.agentReviews.transcriptForCli, { ...scope, review: a.moment });
    expect(shown.transcript?.review).toBe(a.review);

    const status = await t.query(api.agentReviews.statusForCli, { ...scope, source: "app", batch: "b1" });
    expect(status.counts).toEqual({ queued: 0, running: 1, done: 1, failed: 0, cancelled: 0 });
    expect(status.averages).toMatchObject({ of: 1, took_ms: 300_000, notional_usd: 2.5, findings: 2 });
    // The account a review ran under is read through the viewer's masks: a pooled copy of a login its sharer hides reads as
    // the label, and a review that ran on a machine that is not theirs reads as the machine.
    const signedIn = async () => t.withIdentity({ subject: `${(await t.run((ctx) => ctx.db.query("devices").collect())).find((d: any) => d.device_id === "host-2")!.user_id}|session` });
    const accounts = async () => (await t.query(api.agentReviews.statusForCli, { ...scope, source: "app", batch: "b1" })).recent.map((r: any) => r.account);
    expect(await accounts()).toEqual(["p1"]);
    const shareId = await t.run(async (ctx) => {
      const device = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "host-2")!;
      const hider = await ctx.db.insert("users", { email: "mia.cole@example.dev", hide_email: true } as any);
      const share = await ctx.db.insert("account_shares", { user_id: hider, provider: "claude", email: "mia.cole@example.dev", holder_device_id: "x", shared_at: 1 } as any);
      await ctx.db.patch(device._id, { cc_accounts: { profiles: [{ name: "p1", email: "mia.cole@example.dev", pool_share_id: String(share) }] } } as any);
      return String(share);
    });
    expect(await accounts()).toEqual([`pool-teammate-${shareTail(shareId)}`]);
    await t.run(async (ctx) => { for (const r of await ctx.db.query("agent_reviews").collect()) await ctx.db.patch(r._id, { claim_device: "elsewhere" }); });
    expect(await accounts()).toEqual(["the elsewhere account"]);
    // The judge's own page reads the same way.
    const page: any = await (await signedIn()).query(api.lineStages.reviews, { project: String(ids.project), judge: "review" });
    expect([...page.running, ...page.recent].map((r: any) => r.account)).toEqual([null, "the elsewhere account"]);
    // A running review reads the same way, on both pages.
    await t.run(async (ctx) => { for (const r of await ctx.db.query("agent_reviews").collect()) await ctx.db.patch(r._id, { account: "p1" }); });
    const live: any = await (await signedIn()).query(api.lineStages.reviews, { project: String(ids.project), judge: "review" });
    const status2: any = await t.query(api.agentReviews.statusForCli, { ...scope, source: "app", batch: "b1" });
    expect([...live.running, ...live.recent, ...status2.running, ...status2.recent].map((r: any) => r.account)).toEqual(Array(live.running.length + live.recent.length + status2.running.length + status2.recent.length).fill("the elsewhere account"));
  }, 120_000);

  test("other publishers' queued reviews ahead in the queue do not starve a machine's own", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"], batch: "b1" });
    await extract();
    // Older reviews of a judge someone else published fill the head of the queue.
    await t.run(async (ctx) => {
      const mine = (await ctx.db.query("agent_reviews").collect())[0]!;
      const judge = (await ctx.db.get(mine.judge_id))!;
      const stranger = await ctx.db.insert("users", { name: "Stranger" } as any);
      const { _id: _j, _creationTime: _jc, ...judgeFields } = judge as any;
      const theirs = await ctx.db.insert("judges", { ...judgeFields, publisher_user_id: stranger } as any);
      const { _id, _creationTime, ...fields } = mine as any;
      for (let i = 0; i < 12; i++) await ctx.db.insert("agent_reviews", { ...fields, judge_id: theirs, short_id: `rv-9${i}`, created_at: mine.created_at - 1000 + i } as any);
    });
    const claims = await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 });
    expect(claims).toHaveLength(1);
    // The other publisher's reviews stay queued for their own machine.
    const rows = await t.run((ctx) => ctx.db.query("agent_reviews").collect());
    expect(rows.filter((r: any) => r.status === "queued")).toHaveLength(12);
  });

  test("a session cut off by a limit queues again without spending a try; one that keeps failing fails, and a lapsed lease goes back", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const lease = async () => (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    const back = (review: string, o: Record<string, unknown>) => t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review, ok: false, ...o });
    const r = await lease();
    expect(await back(r.review, { error: "usage limit reached", retry: true })).toMatchObject({ status: "queued" });
    expect((await t.run(async (ctx) => (await ctx.db.query("agent_reviews").collect())[0]!)).attempts).toBe(0);
    for (const n of [1, 2]) expect(await back((await lease()).review, { error: `crash ${n}` })).toMatchObject({ status: "queued" });
    expect(await back((await lease()).review, { error: "crash 3" })).toMatchObject({ status: "failed", error: "crash 3" });
    expect(await t.run((ctx) => ctx.db.query("judge_runs").collect())).toMatchObject([{ status: "failed", reason: "crash 3" }]);

    // Retry gives it fresh tries; a lease nobody renews goes back to the queue at the next claim.
    expect(await t.mutation(api.agentReviews.retryForCli, { ...scope, source: "app" })).toMatchObject({ queued: 1 });
    const again = await lease();
    expect(await t.mutation(api.agentReviews.renewForCli, { api_token: TOKEN, device_id: "host-1", reviews: [again.review, "rv-999"] })).toEqual({ lost: ["rv-999"] });
    await t.run(async (ctx) => { const row = (await ctx.db.query("agent_reviews").collect())[0]!; await ctx.db.patch(row._id, { lease_until: Date.now() - 1 }); });
    expect((await lease()).review).toBe(again.review);
    expect(await t.mutation(api.agentReviews.renewForCli, { api_token: TOKEN, device_id: "host-2", reviews: [again.review] })).toEqual({ lost: [again.review] });
  }, 120_000);

  test("a refusal as a review starts ends every review of the moment for good, and its text and every transcript go", async () => {
    textDeletion.on = true;
    s.objects.clear();
    const { t, ids, scope, extract } = await setup();
    // A source that keeps its bodies: nothing but this ever deletes them.
    await t.run((ctx) => ctx.db.patch(ids.source, { config: { moment_storage: "codecast", moment_retention: "keep" } } as any));
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const lease = (slots = 1) => t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots });
    const done = (review: string, o: Record<string, unknown>) => t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review, ok: false, ...o });
    const rows = () => t.run((ctx) => ctx.db.query("agent_reviews").collect());
    const gz = (said: string) => btoa(String.fromCharCode(...gzipSync(strToU8(JSON.stringify({ turns: [[{ kind: "text", text: said }]] })))));
    const mine = () => [...s.objects.keys()].filter((k) => k.includes(String(ids.source)));
    const [r] = await lease();
    // Other judges' reviews of the same moment: one waits, one runs, one is over and kept its transcript.
    await t.run(async (ctx) => {
      const { _id, _creationTime, ...fields } = (await ctx.db.query("agent_reviews").collect())[0]! as any;
      const key = `moments/${ids.source}/reviews/rv-93.json.gz`;
      s.objects.set(key, new Uint8Array([1]));
      await ctx.db.insert("agent_reviews", { ...fields, short_id: "rv-91", status: "queued", created_at: fields.created_at + 1000 });
      await ctx.db.insert("agent_reviews", { ...fields, short_id: "rv-92" });
      await ctx.db.insert("agent_reviews", { ...fields, short_id: "rv-93", status: "done", transcript_key: key });
    });
    // Two tries break off, each with a transcript of its own: the later one takes the earlier one's place.
    expect(await done(r.review, { error: "crash 1", transcript_gz: gz("first") })).toMatchObject({ status: "queued" });
    const first = (await rows())[0]!.transcript_key!;
    await lease();
    expect(await done(r.review, { error: "crash 2", transcript_gz: gz("second") })).toMatchObject({ status: "queued" });
    await filing(t);
    expect(s.objects.has(first)).toBe(false);
    expect(mine()).toHaveLength(3);
    await lease();
    expect(await done(r.review, { refused: true, error: "left out" })).toMatchObject({ status: "cancelled" });
    // The one running meanwhile was cancelled with it: it files nothing and leaves nothing.
    await expect(done("rv-92", { ok: true, findings_text: FINDINGS, transcript_gz: gz("third") })).rejects.toThrow("not running on this machine");
    await filing(t);
    expect(mine()).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("signals").collect())).toEqual([]);
    const after = await rows();
    expect(after.map((x) => [x.short_id, x.status])).toEqual([[r.review, "cancelled"], ["rv-91", "cancelled"], ["rv-92", "cancelled"], ["rv-93", "done"]]);
    expect(after.every((x) => x.transcript_key === undefined)).toBe(true);
    expect((await t.run((ctx) => ctx.db.query("moments").collect()))[0]!.body_key).toBeUndefined();
    for (const cancelled of [false, true]) expect(await t.mutation(api.agentReviews.retryForCli, { ...scope, source: "app", cancelled })).toMatchObject({ queued: 0 });
    expect((await rows())[0]!.error).toBe("left out");
    expect(await lease(5)).toEqual([]);
  }, 120_000);

  test("a refusal that arrives after the lease lapsed still ends every review of the moment, once or twice sent", async () => {
    textDeletion.on = true;
    for (const elsewhere of [false, true]) {
      s.objects.clear();
      const { t, scope, extract } = await setup();
      await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1", "c_2"] });
      await extract();
      const claim = (device_id: string, slots: number) => t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id, slots });
      const [r] = await claim("host-1", 1);
      // Nobody renewed it: it waits its turn again, or runs on another machine by now.
      await t.run(async (ctx) => {
        const row = (await ctx.db.query("agent_reviews").collect()).find((x) => x.short_id === r.review)!;
        await ctx.db.patch(row._id, elsewhere ? { claim_device: "host-2" } : { status: "queued", claim_device: undefined, lease_until: undefined });
      });
      const refuse = (api_token = TOKEN, review = r.review) => t.action(api.agentReviews.doneForCli, { api_token, device_id: "host-1", review, ok: false, refused: true, error: "left out" });
      await expect(refuse("x".repeat(64))).rejects.toThrow("Unauthorized");
      for (let i = 0; i < 2; i++) expect(await refuse()).toMatchObject({ status: "cancelled" });
      expect(await refuse(TOKEN, "rv-none")).toMatchObject({ status: "gone" });
      if (elsewhere) await expect(t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-2", review: r.review, ok: true, findings_text: FINDINGS })).rejects.toThrow("not running on this machine");
      await filing(t);
      const rows = await t.run((ctx) => ctx.db.query("agent_reviews").collect());
      expect(rows.find((x) => x.short_id === r.review)).toMatchObject({ status: "cancelled", refused: true });
      expect(await t.run((ctx) => ctx.db.query("signals").collect())).toEqual([]);
      const moments = await t.run((ctx) => ctx.db.query("moments").collect());
      expect(moments.find((m) => m.subject === r.subject)!.body_key).toBeUndefined();
      // The other moment is untouched and is all there is left to claim.
      expect(moments.find((m) => m.subject !== r.subject)!.body_key).toBeDefined();
      expect((await claim("host-1", 5)).map((c: any) => c.subject)).toEqual([r.subject === "c_1" ? "c_2" : "c_1"]);
    }
  }, 120_000);

  test("a refusal from someone who does not publish the judge changes nothing, also when they name the machine that runs it", async () => {
    textDeletion.on = true;
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const other = "o".repeat(64);
    await t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Bo" } as any);
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(other), name: "cli", created_at: T0, last_used_at: T0 } as any);
    });
    const key = "moments/kept.json.gz";
    s.objects.set(key, new Uint8Array([1]));
    const rows = () => t.run(async (ctx) => ({ reviews: await ctx.db.query("agent_reviews").collect(), moments: await ctx.db.query("moments").collect() }));
    for (const running of [false, true]) {
      if (running) expect(await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 })).toHaveLength(1);
      await t.run(async (ctx) => ctx.db.patch((await ctx.db.query("agent_reviews").collect())[0]!._id, { transcript_key: key }));
      const before = await rows();
      expect(before.reviews[0]).toMatchObject(running ? { status: "running", claim_device: "host-1" } : { status: "queued" });
      await expect(t.action(api.agentReviews.doneForCli, { api_token: other, device_id: "host-1", review: before.reviews[0]!.short_id, ok: false, refused: true })).rejects.toThrow("Unauthorized");
      await filing(t);
      expect(await rows()).toEqual(before);
      expect(s.objects.has(before.moments[0]!.body_key!)).toBe(true);
      expect(s.objects.has(key)).toBe(true);
    }
  }, 120_000);

  test("the judge's publisher refuses nothing once they have left its workspace", async () => {
    textDeletion.on = true;
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const review = await t.run(async (ctx) => {
      for (const m of await ctx.db.query("team_memberships").collect()) await ctx.db.delete(m._id);
      for (const j of await ctx.db.query("judges").collect()) if (!j.workspace?.startsWith("team:")) await ctx.db.patch(j._id, { workspace: `team:${await ctx.db.insert("teams", { name: "Left", invite_code: "left", created_at: T0 } as any)}` } as any);
      return (await ctx.db.query("agent_reviews").collect())[0]!;
    });
    await expect(t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: review.short_id, ok: false, refused: true })).rejects.toThrow("Unauthorized");
    expect((await t.run((ctx) => ctx.db.get(review._id)))!.status).toBe("queued");
  }, 120_000);

  test("a refusal ends a review another machine runs, though that machine never answers again and the moment is read anew", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    await t.run(async (ctx) => {
      const { _id, _creationTime, ...fields } = (await ctx.db.query("agent_reviews").collect())[0]! as any;
      await ctx.db.insert("agent_reviews", { ...fields, short_id: "rv-92", created_at: fields.created_at + 1000 });
    });
    const claim = (device_id: string, slots = 1) => t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id, slots });
    const [mine] = await claim("host-1");
    const [theirs] = await claim("host-2");
    expect(theirs.review).toBe("rv-92");
    await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: mine.review, ok: false, refused: true, error: "left out" });
    const sibling = () => t.run(async (ctx) => (await ctx.db.query("agent_reviews").collect()).find((r) => r.short_id === "rv-92")!);
    const over = await sibling();
    expect(over).toMatchObject({ status: "cancelled", refused: true, error: "left out" });
    expect([over.claim_device, over.lease_until]).toEqual([undefined, undefined]);
    // Were the other machine still there, its next renewal would tell it to stop.
    expect(await t.mutation(api.agentReviews.renewForCli, { api_token: TOKEN, device_id: "host-2", reviews: ["rv-92"] })).toEqual({ lost: ["rv-92"] });

    // The moment is read again and has text. No review of it runs, whatever state a refused row was left in before this.
    const m = (await t.run((ctx) => ctx.db.query("moments").collect()))[0]!;
    expect(m.body_key).toBeUndefined();
    await t.run((ctx) => ctx.db.patch(m._id, { status: "extracting" }));
    s.objects.set("moments-30d/again", new Uint8Array([1]));
    expect(await t.mutation(internal.moments.markReady, { moment_id: m._id, extractor_version: "b".repeat(40), extracted_at: Date.now(), gap_ms: 0, blocks: 1, body_bytes: 1, body_key: "moments-30d/again" })).toBe(true);
    for (const left of [{}, { status: "queued" as const }, { status: "running" as const, claim_device: "host-2", lease_until: Date.now() - 1 }]) {
      await t.run((ctx) => ctx.db.patch(over._id, left));
      expect((await claim("host-1", 5)).filter((c) => c.review === "rv-92" || c.review === mine.review)).toEqual([]);
      expect(await sibling()).toMatchObject({ status: "cancelled", refused: true });
    }
  }, 120_000);

  test("a review whose judge has a gateway goes only to a machine that asks it, and waits unspent for one", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    await t.run(async (ctx) => {
      const judge = (await ctx.db.query("judges").collect())[0]!;
      await ctx.db.patch(judge._id, { agent: { ...judge.agent!, gateway: "gateway.ts" } });
    });
    const row = () => t.run(async (ctx) => (await ctx.db.query("agent_reviews").collect())[0]!);
    // The claim an older cast sends says nothing about gateways.
    expect(await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 5 })).toEqual([]);
    expect(await row()).toMatchObject({ status: "queued", attempts: 0 });
    const claimed = await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-2", slots: 5, asks_gateway: true });
    expect(claimed.map((c) => [c.subject, c.judge.agent.gateway])).toEqual([["c_1", "gateway.ts"]]);
    expect(await row()).toMatchObject({ status: "running", claim_device: "host-2", attempts: 1 });
  }, 120_000);

  test("a moment read again keeps only its newest body", async () => {
    textDeletion.on = true;
    const { t, ids, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const m = (await t.run((ctx) => ctx.db.query("moments").collect()))[0]!;
    await t.run((ctx) => ctx.db.patch(m._id, { status: "extracting" }));
    s.objects.set("moments-30d/again", new Uint8Array([1]));
    const again = { moment_id: m._id, extractor_version: "b".repeat(40), extracted_at: T0, gap_ms: 0, blocks: 1, body_bytes: 1, body_key: "moments-30d/again" };
    expect(await t.mutation(internal.moments.markReady, again)).toBe(true);
    await filing(t);
    expect(s.objects.has(m.body_key!)).toBe(false);
    expect(s.objects.has("moments-30d/again")).toBe(true);
  }, 120_000);

  test("a claim handed back twice keeps one body, and a refusal leaves none", async () => {
    textDeletion.on = true;
    for (const moment_retention of ["review", "keep"]) {
      s.objects.clear();
      const { t, ids, scope, extract } = await setup();
      await t.run((ctx) => ctx.db.patch(ids.source, { config: { moment_storage: "codecast", moment_retention } } as any));
      await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
      await extract();
      await filing(t);
      const m = (await t.run((ctx) => ctx.db.query("moments").collect()))[0]!;
      const back = (body_key: string) => t.mutation(internal.moments.markReady, { moment_id: m._id, extractor_version: "b".repeat(40), extracted_at: T0, gap_ms: 0, blocks: 1, body_bytes: 1, body_key });
      // The later hand back stored its own copy before it found the claim settled.
      s.objects.set("late", new Uint8Array([1]));
      expect(await back("late")).toBe(false);
      // One that read the same thing at the same moment stored the very object the row names.
      expect(await back(m.body_key!)).toBe(false);
      await filing(t);
      expect([...s.objects.keys()]).toEqual([m.body_key!]);
      const [r] = await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 });
      await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: r.review, ok: false, refused: true, error: "left out" });
      await filing(t);
      expect([...s.objects.keys()]).toEqual([]);
    }
  }, 120_000);

  test("a body whose row the daily prune already unhooked still goes at the end of its keep", async () => {
    textDeletion.on = true;
    s.objects.clear();
    const { t, ids, scope, extract } = await setup();
    await t.run((ctx) => ctx.db.patch(ids.source, { config: { moment_storage: "codecast", moment_retention: "review" } } as any));
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const m = (await t.run((ctx) => ctx.db.query("moments").collect()))[0]!;
    await t.run((ctx) => ctx.db.patch(m._id, { body_expires_at: Date.now() - 1 }));
    expect(await t.mutation(internal.moments.prune, {})).toMatchObject({ cleared: 1 });
    expect(s.objects.has(m.body_key!)).toBe(true);
    await t.mutation(internal.moments.endKeep, { moment_id: m._id, body_key: m.body_key! });
    await filing(t);
    expect(s.objects.has(m.body_key!)).toBe(false);
  }, 120_000);

  test("a source that keeps text only until its review lets it go once the review has filed, and its transcript never holds it", async () => {
    textDeletion.on = true;
    const { t, ids, scope, extract } = await setup();
    await t.run((ctx) => ctx.db.patch(ids.source, { config: { moment_storage: "codecast", moment_retention: "review" } } as any));
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const [r] = await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 });
    const bodyKey = (await t.run((ctx) => ctx.db.query("moments").collect()))[0]!.body_key!;
    expect(s.objects.has(bodyKey)).toBe(true);
    const transcript = { review: r.review, moment: r.moment, judge: "review", model: "m", turns: [[{ kind: "prompt", text: "PAGE FOR c_1" }, { kind: "tool_use", name: "Bash", text: "./app show" }, { kind: "tool_result", text: "Can we talk Tuesday?" }, { kind: "text", text: "Looked." }]] };
    const gz = btoa(String.fromCharCode(...gzipSync(strToU8(JSON.stringify(transcript)))));
    expect(await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: r.review, ok: true, findings_text: '{"findings": []}', transcript_gz: gz })).toMatchObject({ status: "done" });
    await filing(t);
    await filing(t);
    expect(s.objects.has(bodyKey)).toBe(false);
    expect((await t.run((ctx) => ctx.db.query("moments").collect()))[0]!.body_key).toBeUndefined();
    const review = await t.run(async (ctx) => (await ctx.db.query("agent_reviews").collect())[0]!);
    const kept = strFromU8(gunzipSync(s.objects.get(review.transcript_key!)!));
    expect(kept).toContain("Looked.");
    expect(kept).toContain("./app show");
    expect(kept).not.toContain("PAGE FOR");
    expect(kept).not.toContain("Can we talk Tuesday?");
  }, 120_000);

  test("under review retention the text goes when its review fails for good or is cancelled, and after 24 hours at the latest", async () => {
    textDeletion.on = true;
    const { t, ids, scope, extract } = await setup();
    await t.run((ctx) => ctx.db.patch(ids.source, { config: { moment_storage: "codecast", moment_retention: "review" } } as any));
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1", "c_2", "c_3"] });
    await extract();
    const moments = async () => new Map((await t.run((ctx) => ctx.db.query("moments").collect())).map((m) => [m.subject, m]));
    const at = await moments();
    const held = (subject: string) => s.objects.has(at.get(subject)!.body_key!);
    for (const m of at.values()) expect(m.body_expires_at! - m.extracted_at!).toBe(24 * 60 * 60_000);
    const ends = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((f) => f.name.includes("endKeep"));
    expect(ends.map((f) => f.scheduledTime).sort()).toEqual([...at.values()].map((m) => m.body_expires_at!).sort());

    // A try that broke off keeps the text for the next one; the last one lets it go.
    const [first] = await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 });
    let claim = first;
    for (const status of ["queued", "queued", "failed"]) {
      expect(held(first.subject)).toBe(true);
      expect(await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: claim.review, ok: false, error: "crash" })).toMatchObject({ status });
      if (status === "queued") claim = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
      expect(claim.review).toBe(first.review);
    }
    await filing(t);
    expect(held(first.subject)).toBe(false);

    // Its text is gone, so no retry can run it: it is counted, and keeps the reason it failed for.
    expect(await t.mutation(api.agentReviews.retryForCli, { ...scope, source: "app" })).toMatchObject({ queued: 0, no_text: 1, next: null, left: false });
    expect((await t.run((ctx) => ctx.db.query("agent_reviews").collect())).find((r) => r.short_id === first.review)).toMatchObject({ status: "failed", error: "crash" });

    // One that never ran is ended by its hour, and no other reading's body is.
    const [waits, stopped] = [...at.keys()].filter((k) => k !== first.subject);
    await t.mutation(internal.moments.endKeep, { moment_id: at.get(waits)!._id, body_key: "another reading's" });
    await filing(t);
    expect(held(waits)).toBe(true);
    await t.mutation(internal.moments.endKeep, { moment_id: at.get(waits)!._id, body_key: at.get(waits)!.body_key! });
    await filing(t);
    expect(held(waits)).toBe(false);
    expect(held(stopped)).toBe(true);
    await t.mutation(api.agentReviews.cancelForCli, { ...scope, source: "app" });
    await filing(t);
    expect(held(stopped)).toBe(false);
    for (const m of (await moments()).values()) expect(m.body_key).toBeUndefined();
  }, 120_000);

  test("while deletion is off nothing stored goes, and each copy stays named on its row for a later refusal", async () => {
    // Turning it on needs @infra's word (lib/momentText.ts).
    expect(textDeletion.on).toBe(false);
    {
      const { t, scope } = await setup();
      const set = (moment_retention: "review" | "keep") => t.mutation(api.ingest.updateSource, { ...scope, source: "app", config: { moment_retention } });
      await expect(set("review")).rejects.toThrow("deletes no stored text");
      await set("keep");
      textDeletion.on = true;
      await set("review");
      textDeletion.on = false;
    }
    for (const moment_retention of ["30d", "keep", "review"]) {
      s.objects.clear();
      const { t, ids, scope, extract } = await setup();
      await t.run((ctx) => ctx.db.patch(ids.source, { config: { moment_storage: "codecast", moment_retention } } as any));
      await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1", "c_2"] });
      await extract();
      const rowsOf = (table: "moments" | "agent_reviews") => t.run((ctx) => ctx.db.query(table).collect()) as Promise<any[]>;
      const lease = async () => (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
      const done = (review: string, o: Record<string, unknown>) => t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review, ok: false, ...o });
      // No time in the header: the same words are the same bytes, also a second later.
      const gz = (said: string) => btoa(String.fromCharCode(...gzipSync(strToU8(JSON.stringify({ turns: [[{ kind: "text", text: said }]] })), { mtime: 0 })));
      const r = await lease();
      const at = async () => ({ review: (await rowsOf("agent_reviews")).find((x) => x.short_id === r.review)!, moment: (await rowsOf("moments")).find((x) => x.subject === r.subject)! });
      const body: string = (await at()).moment.body_key;
      const back = async (body_key: string) => {
        s.objects.set(body_key, s.objects.get(body)!);
        return await t.mutation(internal.moments.markReady, { moment_id: (await at()).moment._id, extractor_version: "b".repeat(40), extracted_at: T0, gap_ms: 0, blocks: 1, body_bytes: 1, body_key });
      };
      // Handed back twice, then read again.
      expect(await back("late")).toBe(false);
      const { moment, review } = await at();
      await t.run((ctx) => ctx.db.patch(moment._id, { status: "extracting" }));
      expect(await back("again")).toBe(true);
      expect((await at()).moment).toMatchObject({ body_key: "again", aside_keys: ["late", body] });
      // Two tries break off with different transcripts; a third stores the first one's text again, which is then in use.
      const keys: string[] = [];
      for (const said of ["first", "second", "first"]) {
        if (keys.length) await lease();
        if (keys.length === 2) await t.run((ctx) => ctx.db.patch(review._id, { attempts: 1 }));
        await done(r.review, { error: "crash", transcript_gz: gz(said) });
        keys.push((await at()).review.transcript_key);
      }
      expect(keys[2]).toBe(keys[0]);
      expect((await at()).review).toMatchObject({ transcript_key: keys[0], aside_keys: [keys[1]] });
      await lease();
      await done(r.review, { refused: true, error: "left out" });
      const refused = await at();
      expect(refused.review).toMatchObject({ status: "cancelled", refused: true, dropped_key: keys[0], aside_keys: [keys[1]] });
      expect(refused.review.transcript_key).toBeUndefined();
      expect(refused.moment.body_key).toBeUndefined();
      expect(refused.moment).toMatchObject({ dropped_key: "again", aside_keys: ["late", body] });
      // The other review ends without a refusal; its body goes to the list only where the source keeps text for the review.
      const other = (await rowsOf("moments")).find((x) => x.subject !== r.subject)!;
      await t.mutation(api.agentReviews.cancelForCli, { ...scope, source: "app" });
      expect((await rowsOf("moments")).find((x) => x._id === other._id)!.dropped_key).toBe(moment_retention === "review" ? other.body_key : undefined);
      // The daily prune leaves a row that names copies.
      await t.run((ctx) => ctx.db.patch(refused.moment._id, { status: "failed", due_at: 0 }));
      await t.mutation(internal.moments.prune, {});
      await filing(t);
      expect((await at()).moment.aside_keys).toHaveLength(2);
      expect([...s.objects.keys()].sort()).toEqual([body, "late", "again", keys[0], keys[1], other.body_key].sort());

      // Once deletion is allowed, letting go of the same moment takes what was set aside with it.
      textDeletion.on = true;
      await t.mutation(internal.moments.endKeep, { moment_id: refused.moment._id, body_key: "again" });
      await filing(t);
      for (const k of [body, "late", "again"]) expect(s.objects.has(k)).toBe(false);
      expect((await at()).moment.aside_keys).toBeUndefined();
      expect((await at()).moment.dropped_key).toBeUndefined();
      textDeletion.on = false;
    }
  }, 120_000);

  test("an opt-out after a refusal deletes the text the refusal let go, and replaced copies only where deletion is on", async () => {
    for (const on of [false, true]) {
      s.objects.clear();
      const { t, ids } = await setup();
      for (const k of ["b1", "b2", "t1", "t2"]) s.objects.set(k, new Uint8Array([1]));
      const { moment, review } = await t.run(async (ctx) => {
        const judge = (await ctx.db.query("judges").collect())[0]!;
        const base = { workspace: ids.workspace, source_id: ids.source, created_at: T0, updated_at: T0, attempts: 1 };
        const moment = await ctx.db.insert("moments", { ...base, short_id: "mo-9", kind: "replay", subject: "rp-9", status: "ready", events: 1, first_event_at: T0, event_at: T0, due_at: T0, body_key: "b1" } as any);
        const review = await ctx.db.insert("agent_reviews", { ...base, judge_id: judge._id, judge: "review", judge_version: "v", moment_id: moment, moment_short_id: "mo-9", subject: "rp-9", short_id: "rv-9", status: "running", claim_device: "host-1", transcript_key: "t1" } as any);
        // Each replaced once by a second copy, which is then current.
        await ctx.db.patch(moment, { body_key: "b2" });
        await letGo(ctx, moment, ["b1"]);
        await ctx.db.patch(review, { transcript_key: "t2" });
        await letGo(ctx, review, ["t1"]);
        return { moment, review };
      });
      await t.mutation(internal.agentReviews.settle, { review_id: review, device_id: "host-1", status: "cancelled", refused: true, error: "left out" });
      await filing(t);
      expect([...s.objects.keys()].sort()).toEqual(["b1", "b2", "t1", "t2"]);
      expect(await t.run((ctx) => ctx.db.get(moment))).toMatchObject({ dropped_key: "b2", aside_keys: ["b1"] });
      textDeletion.on = on;
      expect(await t.run((ctx) => purgeReplayMoments(ctx, ids.source, "rp-9"))).toBe(2);
      await filing(t);
      expect([...s.objects.keys()].sort()).toEqual(on ? [] : ["b1", "t1"]);
      textDeletion.on = false;
    }
  }, 120_000);

  test("a filing cut off before it recorded its run runs again from the review and files nothing twice", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const a = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: a.review, ok: true, findings_text: FINDINGS });
    const row = async () => t.run(async (ctx) => (await ctx.db.query("agent_reviews").collect()).find((r) => r.short_id === a.review)!);
    // The findings wait on the review until its run is recorded.
    expect(JSON.parse((await row()).file!)).toHaveLength(2);
    await filing(t);
    expect((await row()).file).toBeUndefined();
    // The action dies after filing every finding but before recording its run: the review reads unfiled again.
    await t.run(async (ctx) => {
      const r = (await ctx.db.query("agent_reviews").collect()).find((x) => x.short_id === a.review)!;
      await ctx.db.delete(r.run_id!);
      await ctx.db.patch(r._id, { run_id: undefined, filed: undefined, file: JSON.stringify(JSON.parse(FINDINGS).findings) });
    });
    for (let i = 0; i < 2; i++) await t.action(internal.agentReviews.fileReview, { review_id: (await row())._id });
    const live = (await t.run((ctx) => ctx.db.query("signals").collect())).filter((x) => !x.retired);
    expect(live).toHaveLength(2);
    const runs = await t.run((ctx) => ctx.db.query("judge_runs").collect());
    expect(runs).toHaveLength(1);
    expect(runs[0]!.signal_ids?.map(String).sort()).toEqual(live.map((x) => String(x._id)).sort());
    expect(await row()).toMatchObject({ filed: 2, run_id: runs[0]!._id });
  }, 120_000);

  test("a finding the door fails to file is filed by a later run of the filing, and the run waits for it", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const a = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    const signalsModule: any = await import("./signals");
    const real = signalsModule.ingestAs._handler;
    let failed = 0;
    signalsModule.ingestAs._handler = async (...args: unknown[]) => {
      if (!failed++) throw new Error("Your request couldn't be completed. Try again later.");
      return real(...args);
    };
    try {
      await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: a.review, ok: true, findings_text: FINDINGS });
      await filing(t);
    } finally {
      signalsModule.ingestAs._handler = real;
    }
    const row = async () => t.run(async (ctx) => (await ctx.db.query("agent_reviews").collect()).find((r) => r.short_id === a.review)!);
    // One of two filed; the review records no run and keeps its findings, and the filing is due again in a minute.
    expect((await t.run((ctx) => ctx.db.query("signals").collect())).filter((x) => !x.retired)).toHaveLength(1);
    expect(await row()).toMatchObject({ file: expect.any(String) });
    expect((await row()).run_id).toBeUndefined();
    const due = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j: any) => j.name.includes("fileReview") && j.state.kind === "pending");
    expect(due.map((j: any) => j.args[0].attempt)).toEqual([1]);
    await t.action(internal.agentReviews.fileReview, { review_id: (await row())._id, attempt: 1 });
    const live = (await t.run((ctx) => ctx.db.query("signals").collect())).filter((x) => !x.retired);
    expect(live).toHaveLength(2);
    const runs = await t.run((ctx) => ctx.db.query("judge_runs").collect());
    expect(runs).toHaveLength(1);
    expect(await row()).toMatchObject({ filed: 2, run_id: runs[0]!._id });
    expect((await row()).file).toBeUndefined();
  }, 120_000);

  test("a filed review that lost a finding is filed again, and only the missing finding is filed", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const a = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: a.review, ok: true, findings_text: FINDINGS });
    await filing(t);
    // The second finding never reached the board, as when the door failed before filings were retried.
    const lost = await t.run(async (ctx) => {
      const [, second] = await ctx.db.query("signals").collect();
      await ctx.db.delete(second!._id);
      return second!.fingerprint;
    });
    await t.mutation(internal.agentReviewsRepair.refileReview, { review: a.review, findings: JSON.stringify(JSON.parse(FINDINGS).findings) });
    await filing(t);
    const live = (await t.run((ctx) => ctx.db.query("signals").collect())).filter((x) => !x.retired);
    expect(live).toHaveLength(2);
    expect(live.filter((x) => x.fingerprint === lost)).toHaveLength(1);
    const runs = await t.run((ctx) => ctx.db.query("judge_runs").collect());
    expect(runs).toHaveLength(1);
    expect(runs[0]!.signal_ids?.map(String).sort()).toEqual(live.map((x) => String(x._id)).sort());
  }, 120_000);

  test("a review of a moment read again replaces what the earlier one filed; cancel stops what waits", async () => {
    const { t, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const first = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: first.review, ok: true, findings_text: FINDINGS });
    await filing(t);
    await t.mutation(internal.agentReviews.enqueue, { moment_id: (await t.run(async (ctx) => (await ctx.db.query("moments").collect())[0]!._id)), judge_id: (await t.run(async (ctx) => (await ctx.db.query("judges").collect())[0]!._id)) });
    const second = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    const one = JSON.stringify({ findings: [JSON.parse(FINDINGS).findings[0]] });
    expect(await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: second.review, ok: true, findings_text: one })).toMatchObject({ status: "done", findings: 1 });
    await filing(t);
    const signals = await t.run((ctx) => ctx.db.query("signals").collect());
    // The same words on the same moment are the same finding; the one not found again leaves.
    expect(signals.filter((x) => !x.retired)).toHaveLength(1);
    expect(signals.find((x) => x.retired)?.retired?.reason).toBe(`replaced by ${second.review}, a newer review of the same moment`);

    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_2", "c_3"], batch: "b2" });
    await extract();
    expect(await t.mutation(api.agentReviews.cancelForCli, { ...scope, source: "app", batch: "b2" })).toEqual({ cancelled: 2, left: false });
    expect(await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 5 })).toEqual([]);
  }, 120_000);

  test("findings held while no profile let the judge open problems are filed again once one does, each opening its problem", async () => {
    const { t, ids, scope, extract } = await setup();
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const r = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: r.review, ok: true, findings_text: FINDINGS });
    await filing(t);
    expect((await t.run((ctx) => ctx.db.query("signals").collect())).map((x) => [x.attach, x.task_id])).toEqual([["held", undefined], ["held", undefined]]);
    await t.run((ctx) => ctx.db.patch(ids.project, { line_profile: { finders: [{ id: "review", source: "judge:review", kind: ["prompt_miss", "bug"], fingerprint: "agent:<contact>", opens_causes: true }], changed_at: T0 } } as any));
    const out = await t.action(internal.agentReviewsRepair.refileHeld, { workspace: ids.workspace, judge: "review" });
    expect(out).toMatchObject({ refiled: 2, left: false });
    expect(out.tasks).toHaveLength(2);
    const rows = await t.run((ctx) => ctx.db.query("signals").collect());
    expect(rows.filter((x) => x.retired).map((x) => x.retired!.reason)).toEqual(["filed again once judge:review could open problems", "filed again once judge:review could open problems"]);
    const live = rows.filter((x) => !x.retired);
    expect(live.map((x) => x.attach)).toEqual(["new", "new"]);
    const [run] = await t.run((ctx) => ctx.db.query("judge_runs").collect());
    expect([...run!.signal_ids!].sort()).toEqual(live.map((x) => x._id).sort());
  }, 120_000);

  test("a finding that named two causes is listed again as one finding per cause; a relist of one item changes nothing", async () => {
    const { t, ids, scope, extract } = await setup();
    await t.run((ctx) => ctx.db.patch(ids.project, { line_profile: { finders: [{ id: "review", source: "judge:review", kind: ["prompt_miss", "bug"], fingerprint: "agent:<contact>", opens_causes: true }], changed_at: T0 } } as any));
    await t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] });
    await extract();
    const r = (await t.action(api.agentReviews.claimForCli, { api_token: TOKEN, device_id: "host-1", slots: 1 }))[0];
    const one = JSON.stringify({ findings: [JSON.parse(FINDINGS).findings[0]] });
    await t.action(api.agentReviews.doneForCli, { api_token: TOKEN, device_id: "host-1", review: r.review, ok: true, findings_text: one });
    await filing(t);
    const [mixed] = await t.run((ctx) => ctx.db.query("signals").collect());
    const item = (what: string, cause: string) => ({ what, evidence: [{ quote: "q" }], hurt: "h", severity: 5, layer: "software", cause, cause_checked: false });

    expect(await t.action(internal.agentReviewsRepair.relistFinding, { signal: mixed!.short_id, findings: JSON.stringify({ findings: [item("A reminder opened a new thread.", "chatId passed as thread id")] }) })).toMatchObject({ relisted: [] });
    const out = await t.action(internal.agentReviewsRepair.relistFinding, { signal: mixed!.short_id, findings: JSON.stringify({ findings: [item("A reminder opened a new thread.", "chatId passed as thread id"), item("A heads-up came from another address.", "heads-up sends from the canonical domain")] }) });
    expect(out.relisted).toHaveLength(2);
    const rows = await t.run((ctx) => ctx.db.query("signals").collect());
    expect(rows.find((x) => x._id === mixed!._id)!.retired!.reason).toBe(`listed again one cause per finding: ${out.relisted.join(", ")}`);
    const live = rows.filter((x) => !x.retired);
    expect(live.map((x) => x.short_id).sort()).toEqual([...out.relisted].sort());
    expect(live.every((x) => x.moment === mixed!.moment && x.subject === mixed!.subject)).toBe(true);
    await expect(t.action(internal.agentReviewsRepair.relistFinding, { signal: mixed!.short_id, findings: "{}" })).rejects.toThrow(/not a live judge finding/);
  }, 120_000);

  test("an agent judge is refused on a source that keeps its moments on the host, and a bulk start needs one", async () => {
    const { t, scope } = await setup();
    await t.mutation(api.ingest.updateSource, { ...scope, source: "app", config: { moment_storage: "host" } });
    const r = await t.mutation(api.moments.publish, { ...scope, source: "app", device_id: "host-1", root: "/repo", extractors: [{ kind: "conversation", path: ".codecast/moments/conversation.ts", version: "b".repeat(40), quiet_ms: 0, timeout_ms: 30_000 }], judges: [REVIEWER] });
    expect(r.problems).toEqual([expect.stringContaining("an agent judge reads moments kept in codecast")]);
    await t.mutation(api.moments.publish, { ...scope, source: "app", device_id: "host-1", root: "/repo", extractors: [{ kind: "conversation", path: ".codecast/moments/conversation.ts", version: "b".repeat(40), quiet_ms: 0, timeout_ms: 30_000 }], judges: [] });
    await expect(t.mutation(api.agentReviews.startForCli, { ...scope, source: "app", kind: "conversation", subjects: ["c_1"] })).rejects.toThrow("no agent judge");
  }, 120_000);
});
