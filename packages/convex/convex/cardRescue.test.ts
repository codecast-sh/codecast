// A card stuck with its readers is moved on (cardRescue.ts): dead readers are replaced, a refused card finds an owner,
// and one with neither reaches its person marked as not passed. A station's end leaves its card's readers running.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { OWNER_WINDOW_MS, PER_PASS, READER_ASK_MS, READER_SILENT_MS, RESTART_AFTER_MS } from "./cardRescue";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "f".repeat(64);
const HOUR = 3600_000;
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

type Opts = { asker?: Record<string, unknown>; reader?: Record<string, unknown>; card?: Record<string, unknown>; checks?: Array<[string, string]>; task?: Record<string, unknown>; cards?: number; paused?: boolean; role?: boolean };

async function world(opts: Opts = {}) {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const ana = await ctx.db.insert("users", { name: "Ana" });
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: now, invite_code: "x", features: { org: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: now } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    const conv = (extra: Record<string, unknown>) => ctx.db.insert("conversations", { user_id: ana, team_id: team, agent_type: "claude_code", started_at: now, updated_at: now, message_count: 3, is_private: false, status: "active", project_path: "/repo", ...extra } as any);
    const log = await conv({ session_id: "s-log", short_id: "jx7runl", is_workflow_primary: true });
    const task = await ctx.db.insert("tasks", { short_id: "ct-9", title: "Fee", status: "in_review", task_type: "task", priority: "medium", source: "human", user_id: ana, team_id: team, workspace: `team:${team}`, created_at: now, updated_at: now, ...opts.task } as any);
    const role = opts.role ? await ctx.db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: team, host_user_id: ana, name: "Release Captain", handle: "release", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ana }, status: "active", created_by: ana, created_at: now, updated_at: now } as any) : null;
    const cards: any[] = [];
    for (let i = 0; i < (opts.cards ?? 1); i++) {
      const asker = await conv({ session_id: `s-ask${i}`, short_id: `jx7ask${i}`, parent_conversation_id: log, ...opts.asker });
      const readers: any[] = [];
      for (const angle of ["cold", "record"]) readers.push({ angle, conversation_id: await conv({ session_id: `s-${angle}${i}`, short_id: `jx7${angle[0]}r${i}`, parent_conversation_id: asker, is_subagent: true, ...opts.reader }) });
      const card = await ctx.db.insert("session_decisions", {
        conversation_id: asker, session_id: `s-ask${i}`, user_id: ana, short_id: `sd-${i + 1}`, question: `Ship change ${i + 1}?`, options: [{ label: "Ship" }, { label: "No" }],
        blocking: true, status: "checking", check_version: 2, report_slug: "Page01", readers, task_id: task, team_id: team, asked_user_ids: [ana],
        checks: (opts.checks ?? []).map(([angle, verdict]) => ({ angle, verdict, findings: `${angle} says ${verdict}`, at: now, conversation_id: readers.find((r) => r.angle === angle).conversation_id })),
        held_delivery: { queue: true, announce: true, carried: false }, created_at: now, updated_at: now, ...opts.card,
      } as any);
      if (opts.paused) await ctx.db.patch(card, { workflow_run_id: await ctx.db.insert("workflow_runs", { user_id: ana, workflow_name: "fix", status: "paused", node_statuses: [], primary_conversation_id: log, gate_node_id: "decide", gate_decision_id: card, created_at: now, updated_at: now } as any) });
      cards.push({ card, asker, readers });
    }
    return { ana, team, task, log, role, cards };
  });
  const { card, asker, readers } = ids.cards[0];
  const get = (id: any) => t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  const patch = (id: any, p: any) => t.run((ctx: any) => ctx.db.patch(id, p));
  const all = (table: string) => t.run((ctx: any) => ctx.db.query(table).collect()) as Promise<any[]>;
  const step = () => t.mutation(api.cardRescue.move, { decision_id: card });
  const sweep = (dry = false) => t.mutation(api.cardRescue.sweep, { dry }) as Promise<any[]>;
  const sentTo = async (id: any) => (await all("pending_messages")).filter((m) => String(m.conversation_id) === String(id)).map((m) => String(m.content));
  const verdict = (session: string, v: string) => t.mutation(api.decisionReaders.readVerdict, { api_token: TOKEN, decision_id: "sd-1", session_id: session, verdict: v, findings: "Checked." }) as Promise<any>;
  // The rescue's clock moves by dating what it recorded back.
  const later = async (ms: number) => {
    const r = (await get(card)).read_rescue;
    await patch(card, { read_rescue: { ...r, ...(r.started_at ? { started_at: r.started_at - ms } : {}), ...(r.told ? { told: { ...r.told, at: r.told.at - ms } } : {}) } });
  };
  return { t, ...ids, card, asker, readers, get, patch, all, step, sweep, sentTo, verdict, later };
}
const DEAD = { inbox_killed_at: 1 };

test("readers at work are left alone, and one silent past any real read is not", async () => {
  const w = await world();
  expect(await w.step()).toBe("wait");
  await w.patch(w.readers[0].conversation_id, { updated_at: Date.now() - READER_SILENT_MS - 1000, started_at: 1 });
  expect(await w.step()).toBe("start");
  const card = await w.get(w.card);
  // Only the silent one is replaced, and it is stopped so it cannot read the card twice.
  expect(String(card.readers.find((r: any) => r.angle === "record").conversation_id)).toBe(String(w.readers[1].conversation_id));
  expect(String(card.readers.find((r: any) => r.angle === "cold").conversation_id)).not.toBe(String(w.readers[0].conversation_id));
  expect((await w.get(w.readers[0].conversation_id)).inbox_killed_at).toBeGreaterThan(0);
});

/** A card whose readers went silent; `ask` files the first one's own access card, asked `ago` ms back. */
async function silent() {
  const w = await world({ reader: { updated_at: Date.now() - READER_SILENT_MS - 1000, started_at: 1 } });
  const [cold, record] = w.readers.map((r: any) => r.conversation_id);
  const ask = (ago: number) => w.t.run((ctx: any) => ctx.db.insert("session_decisions", { conversation_id: cold, session_id: "s-cold0", user_id: w.ana, short_id: "sd-50", question: "Let it read the page?", options: [{ label: "Approve" }, { label: "Deny" }], blocking: true, status: "pending", created_at: Date.now() - ago, updated_at: Date.now() } as any)) as Promise<any>;
  const seat = async (angle: string) => String((await w.get(w.card)).readers.find((r: any) => r.angle === angle).conversation_id);
  return { ...w, cold, record, ask, seat };
}

test("a silent reader waiting on a person's answer to its own card keeps its seat, and loses it once killed", async () => {
  const w = await silent();
  const access = await w.ask(0);
  expect(await w.step()).toBe("start");
  expect(await w.seat("cold")).toBe(String(w.cold));
  expect(await w.seat("record")).not.toBe(String(w.record));
  expect((await w.get(w.cold)).inbox_killed_at).toBeUndefined();
  await w.patch(w.cold, DEAD);
  await w.later(HOUR);
  expect(await w.step()).toBe("start");
  expect(await w.seat("cold")).not.toBe(String(w.cold));
  expect((await w.get(access)).status).toBe("pending");
});

test("a reader whose question nobody answers in time holds the card no longer: its person sees it marked unread, and no reader starts to ask again", async () => {
  const w = await silent();
  const access = await w.ask(READER_ASK_MS + 1000);
  // The other reader may still pass or refuse it, so the card waits while that one reads.
  await w.patch(w.record, { updated_at: Date.now() });
  expect(await w.step()).toBe("wait");
  await w.patch(w.record, { updated_at: 1 });
  expect(await w.step()).toBe("show");
  expect(await w.get(w.card)).toMatchObject({ status: "pending", unpassed: { why: "unread" } });
  expect([await w.seat("cold"), await w.seat("record")]).toEqual([String(w.cold), String(w.record)]);
  expect((await w.get(access)).status).toBe("pending");
});

test("a card one reader refused goes to its owner, not its person, when the other's question runs out of time", async () => {
  const w = await silent();
  await w.ask(READER_ASK_MS + 1000);
  await w.verdict("s-record0", "stand_down");
  expect(await w.step()).toBe("tell");
  expect((await w.get(w.card)).status).toBe("checking");
});

test("a silent reader that joined another session's access ask waits with it, for as long", async () => {
  const w = await silent();
  const access = await w.ask(0);
  await w.t.run(async (ctx: any) => {
    const secret = await ctx.db.insert("secrets", { workspace: `team:${w.team}`, team_id: w.team, short_id: "sec-1", name: "page-password", kind: "key", status: "ready", created_by: w.ana, created_at: 1, updated_at: 1 } as any);
    await ctx.db.insert("secret_access_asks", { secret_id: secret, workspace: `team:${w.team}`, user_id: w.ana, why: "The page", at: Date.now(), conversation_id: w.cold, also_from: [w.record], decision_id: access } as any);
  });
  expect(await w.step()).toBe("wait");
  await w.patch(access, { created_at: Date.now() - READER_ASK_MS - 1000 });
  expect(await w.step()).toBe("show");
});

test("dead readers are replaced on the same version though the asker is dead, and their pass reaches the person", async () => {
  const w = await world({ asker: DEAD, reader: DEAD });
  expect(await w.step()).toBe("start");
  const card = await w.get(w.card);
  expect(card).toMatchObject({ status: "checking", check_version: 2, read_rescue: { starts: 1 } });
  const fresh = await Promise.all(card.readers.map((r: any) => w.get(r.conversation_id)));
  for (const r of fresh) expect(r).toMatchObject({ is_subagent: true, parent_conversation_id: w.asker });
  const start = [...await w.all("pending_messages")].map((m) => String(m.content)).concat(fresh.map((r: any) => String(r.subagent_queued_start?.prompt ?? "")));
  expect(start.some((s) => s.includes("cast decide read sd-1 --version 2") && s.includes("Reading a card cold"))).toBe(true);
  expect(await w.step()).toBe("wait");
  for (const r of fresh) await w.verdict(r.session_id, "pass");
  expect(await w.get(w.card)).toMatchObject({ status: "pending" });
  expect((await w.get(w.card)).unpassed).toBeUndefined();
});

test("a reader started again for a form is handed its fields", async () => {
  const form = { fields: [{ key: "k_scope", label: "Which orders?", type: "select", options: ["All", "Only the first"] }] };
  const w = await world({ reader: DEAD, card: { kind: "form", options: [], form } });
  expect(await w.step()).toBe("start");
  const prompts = await readerPrompts(w);
  expect(prompts).toHaveLength(2);
  for (const p of prompts) expect(p).toContain(`1. "Which orders?": a menu of "All", "Only the first"; required, starts empty`);
});

test("a page added through the CLI's route holds the card, and the reply tells the CLI to start its readers", async () => {
  const w = await world({ card: { status: "pending", check_version: undefined, readers: undefined, held_delivery: undefined, report_slug: undefined } });
  const res = await w.t.fetch("/cli/decide", { method: "POST", body: JSON.stringify({ api_token: TOKEN, action: "edit", session_id: "s-ask0", decision_id: "sd-1", report_slug: "Page01", check: true }) });
  expect(await res.json()).toMatchObject({ status: "checking", reread: true, check_version: 1 });
  expect(await w.get(w.card)).toMatchObject({ status: "checking", report_slug: "Page01" });
});

test("a verdict already in is kept when the other reader died", async () => {
  const w = await world({ reader: DEAD, checks: [["cold", "pass"]] });
  expect(await w.step()).toBe("start");
  const card = await w.get(w.card);
  expect(card.checks).toHaveLength(1);
  expect((await w.verdict((await w.get(card.readers.find((r: any) => r.angle === "record").conversation_id)).session_id, "pass")).passed).toBe(true);
});

test("restarts are spaced and bounded, then the person sees the card marked unread", async () => {
  const w = await world({ asker: DEAD, reader: DEAD });
  for (let n = 0; n < RESTART_AFTER_MS.length; n++) {
    expect(await w.step()).toBe("start");
    for (const r of (await w.get(w.card)).readers) await w.patch(r.conversation_id, DEAD);
    if (n + 1 < RESTART_AFTER_MS.length) {
      expect(await w.step()).toBe("wait");
      await w.later(RESTART_AFTER_MS[n + 1]);
    }
  }
  expect(await w.step()).toBe("show");
  expect(await w.get(w.card)).toMatchObject({ status: "pending", unpassed: { why: "unread" } });
  expect((await w.all("decision_inbox")).filter((i) => String(i.user_id) === String(w.ana))).toHaveLength(1);
});

test("one pass starts at most a few cards' readers, and a dry pass none", async () => {
  const w = await world({ cards: 5, asker: DEAD, reader: DEAD });
  const dry = await w.sweep(true);
  expect(dry.reduce((n, r) => n + (r.sessions ?? 0), 0)).toBe(10);
  expect(dry.some((r) => r.moved)).toBe(false);
  expect((await w.sweep()).filter((r) => r.moved)).toHaveLength(PER_PASS.start);
});

test("a refused card goes to its live asker, then the session holding its task, then @release as a task, then its person marked refused", async () => {
  const w = await world({ role: true, checks: [["cold", "pass"]] });
  await w.verdict("s-record0", "stand_down");
  expect((await w.sentTo(w.asker))[0]).toContain("cast decide cancel sd-1");
  expect(await w.step()).toBe("wait");
  const holder = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ana, agent_type: "claude_code", session_id: "s-hold", short_id: "jx7hold", started_at: 1, updated_at: 1, message_count: 1, status: "active", active_task_id: w.task } as any));
  await w.later(OWNER_WINDOW_MS.asker);
  expect(await w.step()).toBe("tell");
  const [line] = await w.sentTo(holder);
  expect(line).toContain("cast decide edit sd-1 --session jx7ask0");
  expect(line).toContain("cast decide cancel sd-1 --note");
  expect(line).toContain("record reader: stand_down\nChecked.");
  await w.later(OWNER_WINDOW_MS.holder);
  expect(await w.step()).toBe("tell");
  const filed = (await w.all("tasks")).filter((x) => x.labels?.includes("stuck-card"));
  expect(filed).toHaveLength(1);
  expect(filed[0]).toMatchObject({ assignee: String(w.role), workspace: `team:${w.team}` });
  expect(filed[0].description).toContain("record reader: stand_down");
  // A stood-down card is never shown while an owner still has it.
  expect(await w.step()).toBe("wait");
  expect((await w.get(w.card)).status).toBe("checking");
  await w.later(OWNER_WINDOW_MS.role);
  expect(await w.step()).toBe("show");
  expect(await w.get(w.card)).toMatchObject({ status: "pending", unpassed: { why: "refused" } });
});

test("an asker the sweep tells hears once which of its pages the server closed; the session holding its task does not", async () => {
  const closed_pages = [{ slug: "Page01", told: false }];
  const refused = await world({ reader: DEAD, checks: [["cold", "revise"]], card: { closed_pages, read_rescue: { starts: RESTART_AFTER_MS.length } } });
  const done = await world({ reader: DEAD, task: { status: "done" }, card: { closed_pages } });
  for (const w of [refused, done]) {
    const holder = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ana, agent_type: "claude_code", session_id: "s-hold", short_id: "jx7hold", started_at: 1, updated_at: 1, message_count: 1, status: "active", active_task_id: w.task } as any));
    expect(await w.step()).toBe("tell");
    const lines = await w.sentTo(w.asker);
    expect([lines.length, lines[0].includes("the server closed it"), lines[0].includes("Page01")]).toEqual([1, true, true]);
    expect((await w.get(w.card)).closed_pages).toEqual([{ slug: "Page01", told: true }]);
    await w.patch(w.card, { closed_pages });
    await w.later(OWNER_WINDOW_MS.asker);
    expect(await w.step()).toBe("tell");
    expect((await w.sentTo(holder)).map((line) => line.includes("the server closed it"))).toEqual([false]);
    expect((await w.get(w.card)).closed_pages).toEqual(closed_pages);
  }
});

test("an asker a person killed is not told or woken; a presenter whose run still waits on the card is", async () => {
  const killed = await world({ asker: DEAD, checks: [["cold", "revise"]] });
  await killed.verdict("s-record0", "pass");
  expect(await killed.sentTo(killed.asker)).toHaveLength(0);
  expect((await killed.get(killed.asker)).inbox_killed_at).toBe(1);
  expect(await killed.step()).toBe("show");
  const presenter = await world({ asker: DEAD, paused: true, checks: [["cold", "revise"]] });
  await presenter.verdict("s-record0", "pass");
  expect(await presenter.sentTo(presenter.asker)).toHaveLength(1);
  expect(await presenter.step()).toBe("wait");
});

test("a card on a closed task gets no readers: its owner is told to take it back", async () => {
  const w = await world({ reader: DEAD, task: { status: "done" } });
  expect(await w.step()).toBe("tell");
  expect((await w.sentTo(w.asker))[0]).toContain("Its task ct-9 is done");
});

test("an edit starts over: a new version, no mark, no owner told", async () => {
  const w = await world({ asker: DEAD, checks: [["cold", "revise"], ["record", "revise"]] });
  expect(await w.step()).toBe("show");
  await w.t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask0", question: "Ship the fee change?" });
  const card = await w.get(w.card);
  expect(card).toMatchObject({ status: "checking", check_version: 3 });
  expect(card.unpassed).toBeUndefined();
  expect(card.read_rescue).toBeUndefined();
});

async function station(checks: Array<[string, string]> = []) {
  const w = await world({ checks });
  const run = await w.t.run((ctx: any) => ctx.db.insert("workflow_runs", { user_id: w.ana, workflow_name: "fix", status: "running", primary_conversation_id: w.log, node_statuses: [{ node_id: "build", status: "running", session_id: "jx7ask0", started_at: 1 }], created_at: 1, updated_at: 1 } as any));
  await w.patch(w.log, { workflow_run_id: run });
  const report = (extra: Record<string, unknown>) => w.t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: run, current_node_id: "build", node_id: "build", session_id: "jx7ask0", node_status: "completed", outcome: "success", ...extra });
  const pause = () => w.t.mutation(api.workflow_runs.pauseAtGate, { api_token: TOKEN, run_id: run, node_id: "decide", prompt: "Ship?", choices: [{ key: "ship", label: "Ship", target: "land" }, { key: "no", label: "No", target: "end" }], asker_session_id: "jx7ask0", asker: "build" });
  /** Run the reader stops the last step scheduled; how many there were. */
  const stopDue = async () => {
    const due = (await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name.includes("stopReader"));
    for (const f of due) await w.t.mutation(api.cardRescue.stopReader, f.args[0]);
    return due.length;
  };
  return { ...w, run, report, pause, stopDue };
}

test("a presenter step's end stops its session and leaves its card's readers reading, their briefs undelivered included", async () => {
  const w = await station();
  await w.t.run((ctx: any) => ctx.db.insert("pending_messages", { conversation_id: w.readers[0].conversation_id, from_user_id: w.ana, owner_user_id: w.ana, content: "brief", status: "pending", created_at: 1, retry_count: 0 } as any));
  await w.report({});
  expect((await w.get(w.asker)).inbox_killed_at).toBeGreaterThan(0);
  for (const r of w.readers) expect((await w.get(r.conversation_id)).inbox_killed_at).toBeUndefined();
  expect((await w.all("pending_messages")).find((m) => m.content === "brief").status).toBe("pending");
  // The gate still takes the card up.
  await w.pause();
  expect(await w.get(w.run)).toMatchObject({ status: "paused", gate_decision_id: w.card });
  for (const s of ["s-cold0", "s-record0"]) await w.verdict(s, "pass");
  expect((await w.get(w.card)).status).toBe("pending");
  // The pass wakes nobody whose step is over, and a reader with no asker left to stop it is stopped once it is done.
  expect((await w.get(w.asker)).inbox_killed_at).toBeGreaterThan(0);
  expect(await w.stopDue()).toBe(2);
  for (const r of w.readers) expect((await w.get(r.conversation_id)).inbox_killed_at).toBeGreaterThan(0);
});

test("a run that is cancelled takes back the card its gate holds, still with its readers, and stops them", async () => {
  const w = await station();
  await w.report({});
  await w.pause();
  await w.t.run(async (ctx: any) => (await import("./workflow_runs")).cancelCore(ctx, await ctx.db.get(w.run)));
  expect((await w.get(w.card)).status).toBe("withdrawn");
  await w.stopDue();
  for (const r of w.readers) expect((await w.get(r.conversation_id)).inbox_killed_at).toBeGreaterThan(0);
});

test("a card its person answers while it is still being read stops the readers its step's end spared", async () => {
  const w = await station();
  await w.report({});
  await w.pause();
  await w.verdict("s-cold0", "pass");
  await w.t.run(async (ctx: any) => (await import("./sessionDecisions")).finalizeAnswer(ctx, await ctx.db.get(w.card), { status: "answered", answer_index: 1 } as any, { kind: "user", id: String(w.ana), user_id: w.ana } as any, { deliver: false }));
  expect((await w.get(w.card)).status).toBe("answered");
  await w.stopDue();
  for (const r of w.readers) expect((await w.get(r.conversation_id)).inbox_killed_at).toBeGreaterThan(0);
});

test("a reader that has given its verdict ends with its presenter's step; one still reading goes on", async () => {
  const w = await station();
  await w.verdict("s-cold0", "pass");
  await w.report({});
  expect((await w.get(w.readers[0].conversation_id)).inbox_killed_at).toBeGreaterThan(0);
  expect((await w.get(w.readers[1].conversation_id)).inbox_killed_at).toBeUndefined();
});

test("a card refused between its step's end and its gate tells its presenter when the gate takes it up, once", async () => {
  const w = await station();
  await w.verdict("s-cold0", "pass");
  await w.report({});
  await w.verdict("s-record0", "revise");
  expect(await w.sentTo(w.asker)).toHaveLength(0);
  await w.pause();
  expect((await w.sentTo(w.asker)).filter((m) => m.includes("did not pass its readers"))).toHaveLength(1);
  expect(await w.step()).toBe("wait");
});

// A new version of a card is read by fresh readers, so the ones it replaces have nothing left to read.
const EDIT = { question: "Ship the fee change?", check_reply: "Fixed." };
const edit = (w: any, args: Record<string, unknown>) => w.t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask0", ...args });
/** Two reader sessions the presenter has just started. */
const started = (w: any) => w.t.run((ctx: any) => Promise.all(["cold", "record"].map(async (angle) => ({
  angle, session: String(await ctx.db.insert("conversations", { user_id: w.ana, team_id: w.team, agent_type: "claude_code", started_at: 1, updated_at: Date.now(), message_count: 3, is_private: false, status: "active", session_id: `s-${angle}-new`, short_id: `jx7n${angle}`, parent_conversation_id: w.asker, is_subagent: true } as any)),
})))) as Promise<Array<{ angle: string; session: string }>>;
const register = (w: any, version: number, readers: Array<{ angle: string; session: string }>) => w.t.mutation(api.decisionReaders.registerReaders, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask0", version, readers });
const ends = (w: any, ids: any[]) => Promise.all(ids.map(async (id) => !!(await w.get(id)).inbox_killed_at));
const old = (w: any) => ends(w, w.readers.map((r: any) => r.conversation_id));
const withdraw = (w: any) => w.t.run(async (ctx: any) => { await (await import("./sessionDecisions")).withdrawCore(ctx, await ctx.db.get(w.card), Date.now()); });
const answer = (w: any) => w.t.run(async (ctx: any) => { await (await import("./sessionDecisions")).finalizeAnswer(ctx, await ctx.db.get(w.card), { status: "answered", answer_index: 1 } as any, { kind: "user", id: String(w.ana), user_id: w.ana } as any, { deliver: false }); });
const reask = (w: any) => w.t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "s-ask0", question: "Ship change 1?", options: [{ label: "Ship" }, { label: "No" }], report_slug: "Page01", check: true });

for (const [name, verdicts, renew] of [
  ["an edit after both readers sent it back", ["revise", "revise"], (w: any) => edit(w, EDIT)],
  ["an edit after one reader answered", ["revise"], (w: any) => edit(w, EDIT)],
  ["an edit before either reader answered", [], (w: any) => edit(w, EDIT)],
  ["the same card asked again", ["revise"], reask],
] as Array<[string, string[], (w: any) => Promise<any>]>) {
  test(`${name} stops the readers it replaces, once each, and the new ones outlive the presenter's step`, async () => {
    const w = await station();
    for (const [i, v] of verdicts.entries()) await w.verdict(["s-cold0", "s-record0"][i], v);
    expect((await renew(w)).check_version).toBe(3);
    const fresh = await started(w);
    expect(await register(w, 3, fresh)).toMatchObject({ readers: 2 });
    await w.report({});
    const stops = await w.stopDue();
    expect({ stops, replaced: await old(w), fresh: await ends(w, fresh.map((r) => r.session)) })
      .toEqual({ stops: 2, replaced: [true, true], fresh: [false, false] });
  });
}

test("an edit that is no new version leaves its readers reading", async () => {
  const w = await station();
  expect((await edit(w, { impact: 4, impact_reason: "The release waits on it" })).reread).toBe(false);
  await w.report({});
  expect(await w.stopDue()).toBe(0);
  for (const r of w.readers) expect((await w.get(r.conversation_id)).inbox_killed_at).toBeUndefined();
});

test("an edit of a card its gate took up stops the readers it replaces", async () => {
  const w = await station();
  await w.report({});
  await w.pause();
  expect((await edit(w, EDIT)).reread).toBe(true);
  expect(await w.stopDue()).toBe(2);
  for (const r of w.readers) expect((await w.get(r.conversation_id)).inbox_killed_at).toBeGreaterThan(0);
});

test("a session outside a run that edits its card or asks it again stops nobody", async () => {
  const w = await station();
  await w.patch(w.asker, { parent_conversation_id: undefined });
  expect((await edit(w, { check_reply: "Fixed." })).reread).toBe(true);
  await w.patch(w.card, { readers: w.readers });
  expect((await reask(w)).check_version).toBe(4);
  expect(await w.stopDue()).toBe(0);
  for (const r of w.readers) expect((await w.get(r.conversation_id)).inbox_killed_at).toBeUndefined();
});

test("a replaced reader seated again on the new version before its stop runs goes on; the other is stopped", async () => {
  const w = await station();
  await edit(w, EDIT);
  await w.patch(w.card, { readers: [w.readers[0]] });
  expect(await w.stopDue()).toBe(2);
  expect((await w.get(w.readers[0].conversation_id)).inbox_killed_at).toBeUndefined();
  expect((await w.get(w.readers[1].conversation_id)).inbox_killed_at).toBeGreaterThan(0);
});

for (const [name, verdicts, settle] of [
  ["withdrawn before either reader answered", [], withdraw],
  ["withdrawn after one reader answered", ["pass"], withdraw],
  ["answered while it was still being read", ["pass"], answer],
] as Array<[string, string[], (w: any) => Promise<any>]>) {
  test(`a card ${name}, its presenter still at work: both readers end with the presenter's step`, async () => {
    const w = await station();
    for (const v of verdicts) await w.verdict("s-cold0", v);
    await settle(w);
    expect(await old(w)).toEqual([false, false]);
    await w.report({});
    await w.stopDue();
    expect(await old(w)).toEqual([true, true]);
  });
}

test("a reader of a withdrawn card that still reads another of the presenter's cards goes on", async () => {
  const w = await station();
  const { _id, _creationTime, ...card } = await w.get(w.card);
  await w.t.run((ctx: any) => ctx.db.insert("session_decisions", { ...card, short_id: "sd-2", question: "Ship change 2?", readers: [w.readers[0]] }));
  await withdraw(w);
  await w.report({});
  expect(await old(w)).toEqual([false, true]);
});

test("readers started again on the same version replace the first two, which are stopped", async () => {
  const w = await station();
  await w.verdict("s-cold0", "pass");
  const fresh = await started(w);
  expect(await register(w, 2, fresh)).toMatchObject({ readers: 2 });
  await w.report({});
  expect(await w.stopDue()).toBe(2);
  expect(await old(w)).toEqual([true, true]);
  expect(await ends(w, fresh.map((r) => r.session))).toEqual([false, false]);
});

test("a reader named again on the same version goes on; the one replaced is stopped", async () => {
  const w = await station();
  const [, record] = await started(w);
  await register(w, 2, [{ angle: "cold", session: String(w.readers[0].conversation_id) }, record]);
  await w.stopDue();
  expect(await old(w)).toEqual([false, true]);
});

test("a session outside a run that starts its readers again stops nobody", async () => {
  const w = await station();
  await w.patch(w.asker, { parent_conversation_id: undefined });
  const fresh = await started(w);
  await register(w, 2, fresh);
  expect(await w.stopDue()).toBe(0);
  expect(await old(w)).toEqual([false, false]);
  expect((await register(w, 1, fresh)).error).toContain("is at version 2");
  expect(await w.stopDue()).toBe(0);
});

for (const [name, move, version] of [["became a new version", (w: any) => edit(w, EDIT), 2], ["was withdrawn", withdraw, 2]] as Array<[string, (w: any) => Promise<any>, number]>) {
  test(`readers started for a card that ${name} before they were named get no seat and are stopped`, async () => {
    const w = await station();
    const fresh = await started(w);
    await move(w);
    expect((await register(w, version, fresh)).error).toBeString();
    await w.stopDue();
    expect(await ends(w, fresh.map((r) => r.session))).toEqual([true, true]);
  });
}

test("a rescue whose second start is refused keeps the first reader's seat, so the station's end knows it for a reader", async () => {
  const w = await station();
  for (const r of w.readers) await w.patch(r.conversation_id, DEAD);
  await w.t.run(async (ctx: any) => {
    let begun = 0;
    const insert = (table: string, doc: any) => {
      if (table === "conversations" && ++begun === 2) throw new Error("no room");
      return ctx.db.insert(table, doc);
    };
    const db = new Proxy(ctx.db, { get: (d, k) => (k === "insert" ? insert : typeof d[k] === "function" ? d[k].bind(d) : d[k]) });
    await ((await import("./cardRescue")).move as any)._handler({ ...ctx, db }, { decision_id: w.card });
  });
  const born = (await w.all("conversations")).filter((c) => String(c.parent_conversation_id) === String(w.asker) && !w.readers.some((r: any) => String(r.conversation_id) === String(c._id)));
  expect(born).toHaveLength(1);
  expect((await w.get(w.card)).readers.map((r: any) => String(r.conversation_id))).toEqual([String(born[0]._id), String(w.readers[1].conversation_id)]);
  await withdraw(w);
  await w.report({});
  expect(await ends(w, [born[0]._id])).toEqual([true]);
});

async function shownCard(w: Awaited<ReturnType<typeof world>>) {
  const shown: any = await w.t.query(api.sessionDecisions.showForCli, { api_token: TOKEN, decision_id: "sd-1" });
  return shown.decision;
}

test("the CLI and the restarted record reader name the same people, cover and role", async () => {
  const w = await world({ reader: DEAD, role: true });
  const ben = await w.t.run(async (ctx: any) => {
    await ctx.db.patch((await ctx.db.query("team_memberships").first())._id, { title: "Founder" });
    return ctx.db.insert("users", { name: "Ben" });
  });
  await w.patch(w.card, { asked_user_ids: undefined });
  expect((await shownCard(w)).recipients).toBe("Ana (Founder)");
  await w.patch(w.card, { asked_user_ids: [ben, w.ana], covering_for: w.ana, holder: { kind: "role", id: w.role } });
  const { recipients } = await shownCard(w);
  expect(recipients).toBe("Ben, Ana (Founder). Ben covers for Ana (Founder). Held by the role Release Captain");
  expect(await w.step()).toBe("start");
  const prompts = await readerPrompts(w);
  expect(prompts.find(p => p.includes("against the record"))).toContain(`It goes to: ${recipients}\n`);
  expect(prompts.find(p => p.includes("Reading a card cold"))).not.toContain("It goes to:");
});

test("a role without a usable name is still identified as a role", async () => {
  const w = await world({ role: true });
  await w.patch(w.role, { name: " " });
  await w.patch(w.card, { holder: { kind: "role", id: w.role } });
  expect((await shownCard(w)).recipients).toBe("Ana. Held by a role whose name is unavailable");
});

test("each unavailable name stays on the card without an address or an id", async () => {
  const w = await world();
  const ids = await w.t.run(async (ctx: any) => [
    await ctx.db.insert("users", { email: "hidden@example.org", hide_email: true }),
    await ctx.db.insert("users", { name: "open@example.org", email: "open@example.org" }),
    await ctx.db.insert("users", { github_username: "jay" }),
  ]);
  await w.patch(w.card, { asked_user_ids: [w.ana, ...ids] });
  expect((await shownCard(w)).recipients).toBe("Ana, name unavailable, name unavailable, jay");
});

test("asking the same card of someone else names them on its new version", async () => {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const user_id = await ctx.db.insert("users", { name: "Ben" });
    await ctx.db.insert("team_memberships", { team_id: w.team, user_id, role: "member", joined_at: 1 });
  });
  const before = await shownCard(w);
  const asked: any = await w.t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "s-ask0", question: before.question, options: [{ label: "Ship" }, { label: "No" }], report_slug: "Page01", check: true, to: ["Ben"] });
  expect(asked.id).toBe(w.card);
  expect(before.recipients).toBe("Ana");
  expect(await shownCard(w)).toMatchObject({ recipients: "Ben", read: { version: 3 } });
});

test.each(["changed", "same", "answered"])("trial adoption preserves answers and rereads only for new people (%s)", async (kind) => {
  const w = await station([["cold", "pass"]]);
  const project = await w.t.run((ctx: any) => ctx.db.insert("projects", { title: "Trial", user_id: w.ana, team_id: w.team, workspace: `team:${w.team}`, status: "active", line_trial: { since: 1, by: w.ana }, created_at: 1, updated_at: 1 }));
  await w.patch(w.task, { project_id: project });
  await w.patch(w.run, { task_id: w.task });
  if (kind !== "same") {
    const ben = await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Ben" }));
    await w.patch(w.card, { asked_user_ids: [ben], covering_for: w.ana });
  }
  if (kind === "answered") await w.patch(w.card, { status: "answered", answer_index: 1, answer_text: "Keep it" });
  const before = await w.get(w.card);
  expect(await w.pause()).toMatchObject({ ok: true });
  const after = await w.get(w.card);
  if (kind === "answered") {
    expect(after).toEqual(before);
    expect((await w.get(w.run)).gate_decision_id).not.toBe(w.card);
    return;
  }
  expect((await w.get(w.run)).gate_decision_id).toBe(w.card);
  expect(after.asked_user_ids).toEqual([w.ana]);
  if (kind === "same") {
    expect(after).toMatchObject({ check_version: 2, readers: before.readers, checks: before.checks });
    return;
  }
  expect(after).toMatchObject({ status: "checking", check_version: 3, readers: [], checks: [] });
  expect(after.covering_for).toBeUndefined();
  expect(await w.stopDue()).toBe(2);
  expect((await w.verdict("s-record0", "pass")).error).toContain("version 3");
  await w.patch(w.card, { created_at: 1, updated_at: 1 });
  expect(await w.step()).toBe("start");
  const prompts = await readerPrompts(w);
  expect(prompts.filter(p => p.includes("cast decide read sd-1 --version 3"))).toHaveLength(2);
  expect(prompts.some(p => p.includes("It goes to: Ana\n"))).toBe(true);
});

async function readerPrompts(w: Awaited<ReturnType<typeof world>>): Promise<string[]> {
  const fresh = await Promise.all((await w.get(w.card)).readers.map((r: any) => w.get(r.conversation_id)));
  return (await w.all("pending_messages")).map((m) => String(m.content)).concat(fresh.map((r: any) => String(r.subagent_queued_start?.prompt ?? ""))).filter((s) => s.includes("cast decide read sd-1"));
}
