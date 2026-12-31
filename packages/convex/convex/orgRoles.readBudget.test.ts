// A role's seat comes down or moves within Convex's read limit, whatever its
// history (ct-122002).
//
// The report: `cast role restart @infra --fresh` failed with "Too many bytes
// read in a single function execution (limit: 104857600 bytes)" on a seat with
// about 140 live triggers and thousands of finished ones. These call the
// public functions on such a seat and measure what each transaction reads, the
// ones it schedules included.
//
//   small   a short history: today's behaviour, whatever the reads cost
//   long    thousands of finished triggers, hundreds live: the same behaviour
//           inside READ_BUDGET
//
// Run:          bun test convex/orgRoles.readBudget.test.ts
// The numbers:  ROLE_READ_REPORT=1 bun test convex/orgRoles.readBudget.test.ts
//               (prints each case's heaviest transaction by index and caller)
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { getDocumentSize } from "convex/values";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const MIB = 1024 * 1024;
/** Convex's own limit, which stops a transaction here as it does in prod. */
const READ_LIMIT = 100 * MIB;
/** What a seat change may read in one transaction. On the long seat one pass
 *  over the live triggers is about 1 MiB, one over the finished ones more than
 *  the budget, and so is one over its messages. */
const READ_BUDGET = 10 * MIB;
const REPORT = !!process.env.ROLE_READ_REPORT;

// ── The read meter ──────────────────────────────────────────────────────────
//
// It sits on the syscalls every ctx.db goes through, so nested and scheduled
// functions are counted too. Rows count as the index serves them, before any
// .filter(); a patch, replace or delete counts the row it reads first. Sizes are
// Convex's own getDocumentSize. It cannot see what only a real deployment adds:
// rows the backend fetches ahead of the ones a query asked for, and index bytes.

type Reads = { calls: number; rows: number; bytes: number };
type Tx = { name: string; bytes: number; calls: number; by: Map<string, Reads> };
/** One top-level call or scheduled function. `nested` pins the transaction a
 *  function called from a mutation belongs to. */
type Scope = { meter: Meter; scheduled: boolean; txs: Map<string, Tx>; nested?: Tx };
type Meter = { txs: Tx[]; cutScheduled: boolean; failAt?: FailAt };
/** Throw at the nth patch of a table, as a bug or a limit in the middle would. */
type FailAt = { table: string; write: number };
type OpenQuery = { key: string; tx?: Tx; shadow?: string; left: number };

const scopes = new AsyncLocalStorage<Scope>();
let uninstall = () => {};

function installMeter() {
  const real = Object.getOwnPropertyDescriptors((globalThis as any).Convex);
  const original = (globalThis as any).Convex;
  const open = new WeakMap<object, Map<string, OpenQuery>>();
  const queriesOf = (sys: object) => open.get(sys) ?? open.set(sys, new Map()).get(sys)!;
  const noteBytes = (tx: Tx, key: string, r: Partial<Reads>) => {
    const row = tx.by.get(key) ?? { calls: 0, rows: 0, bytes: 0 };
    row.calls += r.calls ?? 0; row.rows += r.rows ?? 0; row.bytes += r.bytes ?? 0;
    tx.by.set(key, row);
    tx.calls += r.calls ?? 0; tx.bytes += r.bytes ?? 0;
    if (tx.bytes > READ_LIMIT) throw new Error(`Too many bytes read in a single function execution (limit: ${READ_LIMIT} bytes)\n${describeTx(tx)}`);
  };
  const sizeOf = (doc: any) => (doc ? getDocumentSize(doc) : 0);

  const wrapped = {
    get syscall() {
      const run = original.syscall;
      return (op: string, json: string) => {
        const out = run(op, json);
        if (op !== "1.0/queryStream" || !scopes.getStore()) return out;
        const { query } = JSON.parse(json);
        const source = query.source;
        const key = `${source.indexName ?? `${source.tableName} (full scan)`}${callers()}`;
        const entry: OpenQuery = { key, left: query.operators.find((o: any) => "limit" in o)?.limit ?? Infinity };
        // A filtered query reads the rows it drops: walk the same range unfiltered beside it.
        if (query.operators.some((o: any) => "filter" in o)) entry.shadow = String(JSON.parse(run(op, JSON.stringify({ query: { ...query, operators: [] } }))).queryId);
        queriesOf(run).set(String(JSON.parse(out).queryId), entry);
        return out;
      };
    },
    get asyncSyscall() {
      const run = original.asyncSyscall;
      const sys = original.syscall;
      return async (op: string, json: string) => {
        const scope = scopes.getStore();
        if (!scope) return run(op, json);
        const txNow = async (): Promise<Tx> => {
          if (scope.nested) return scope.nested;
          const name = JSON.parse(await run("1.0/getFunctionMetadata", "{}")).name;
          let tx = scope.txs.get(name);
          if (!tx) {
            tx = { name: scope.scheduled ? `${name} (scheduled)` : name, bytes: 0, calls: 0, by: new Map() };
            scope.txs.set(name, tx);
            scope.meter.txs.push(tx);
          }
          return tx;
        };
        if (scope.scheduled && scope.meter.cutScheduled) throw new Error("cut: this scheduled step never ran");
        const args = JSON.parse(json);
        switch (op) {
          case "1.0/get": {
            const out = await run(op, json);
            const doc = JSON.parse(out);
            noteBytes(await txNow(), `${args.table ?? String(args.id).replace(/^\d+/, "")} (get)`, { calls: 1, rows: doc ? 1 : 0, bytes: sizeOf(doc) });
            return out;
          }
          case "1.0/queryStreamNext": {
            const q = queriesOf(sys).get(String(args.queryId));
            const out = await run(op, json);
            if (!q) return out;
            if (!q.tx) noteBytes((q.tx = await txNow()), q.key, { calls: 1 });
            const { value, done } = JSON.parse(out);
            if (!q.shadow) {
              if (!done) noteBytes(q.tx, q.key, { rows: 1, bytes: sizeOf(value) });
              return out;
            }
            // A query that has its limit reads no further.
            if (done && !q.left) return out;
            q.left--;
            for (;;) {
              const next = JSON.parse(await run(op, JSON.stringify({ queryId: Number(q.shadow) })));
              if (next.done) break;
              noteBytes(q.tx, q.key, { rows: 1, bytes: sizeOf(next.value) });
              if (!done && next.value._id === value._id) break;
            }
            return out;
          }
          case "1.0/queryPage": {
            const source = args.query.source;
            if (args.query.operators.some((o: any) => "filter" in o)) throw new Error("read meter: a filtered page is not measured");
            const out = await run(op, json);
            const page: any[] = JSON.parse(out).page;
            noteBytes(await txNow(), source.indexName ?? `${source.tableName} (full scan)`, { calls: 1, rows: page.length, bytes: page.reduce((n, d) => n + sizeOf(d), 0) });
            return out;
          }
          case "1.0/shallowMerge": case "1.0/replace": case "1.0/remove": {
            const read = async () => JSON.parse(await run("1.0/getTransactionMetrics", "{}")).bytesRead.used;
            const table = args.table ?? String(args.id).replace(/^\d+/, "");
            const fail = scope.meter.failAt;
            if (fail?.table === table && --fail.write === 0) throw new Error(`injected failure at a ${table} write`);
            const before = await read();
            const out = await run(op, json);
            noteBytes(await txNow(), `${table} (write)`, { calls: 1, rows: 1, bytes: (await read()) - before });
            return out;
          }
          case "1.0/runUdf": {
            const nested = await txNow();
            return scopes.run({ ...scope, nested }, () => run(op, json));
          }
          case "1.0/schedule": case "1.0/actions/schedule": case "1.0/actions/mutation": case "1.0/actions/query": case "1.0/actions/action":
            return scopes.run({ meter: scope.meter, scheduled: scope.scheduled || op.endsWith("schedule"), txs: new Map() }, () => run(op, json));
          default:
            return run(op, json);
        }
      };
    },
    get jsSyscall() { return original.jsSyscall; },
  };
  (globalThis as any).Convex = wrapped;
  uninstall = () => { (globalThis as any).Convex = Object.defineProperties({}, real); };
}

/** The two innermost convex functions asking, so repeated reads name their loop. */
function callers(): string {
  const names = (new Error().stack ?? "").split("\n").filter((l) => l.includes("/convex/convex/") && !l.includes("readBudget"))
    .map((l) => /at (?:async )?([\w$.]+) \(/.exec(l)?.[1]).filter(Boolean);
  return names.length ? ` in ${names.slice(0, 2).join(" < ")}` : "";
}

const mib = (n: number) => `${(n / MIB).toFixed(2)} MiB`;
function describeTx(tx: Tx): string {
  const rows = [...tx.by].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 8);
  return [`${tx.name}: ${mib(tx.bytes)} in ${tx.calls} db calls`, ...rows.map(([key, r]) => `  ${key}: ${mib(r.bytes)}, ${r.rows} rows, ${r.calls} calls`)].join("\n");
}
const heaviest = (meter: Meter): Tx => meter.txs.reduce((a, b) => (b.bytes > a.bytes ? b : a));

// ── The seat ────────────────────────────────────────────────────────────────

type Size = { finished: number; live: number; messages: number };
const SMALL: Size = { finished: 12, live: 12, messages: 12 };
const LONG: Size = { finished: 3_000, live: 200, messages: 2_000 };
const TOKEN = "ashot-token";
const LIVE = ["scheduled", "running", "paused"];
const POINTERS = ["originating_conversation_id", "target_conversation_id", "created_by_conversation_id"] as const;

// A trigger's prompt is the run's whole brief, and a finished one keeps its
// last report: about 6 KB a row.
const PROMPT = "Read the deploy's health, the error groups opened since the last run and the disks' free space. ".repeat(45);
const REPORT_TEXT = "Checked every target: all live, no new error groups, disks under 70 percent. ".repeat(22);

/** `spareHistory`: finished triggers already on the session `adopt` seats. */
async function seat(size: Size, opts: { spareHistory?: number } = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ashot" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "t", created_at: 1, last_used_at: 1 });
    const team = await ctx.db.insert("teams", { name: "Acme", features: { org: true }, invite_code: "acme-read-budget", created_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "admin", joined_at: now });
    await ctx.db.insert("devices", { user_id: user, device_id: "box", label: "box", platform: "linux", last_seen: now });
    const session = (short: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: user, team_id: team, agent_type: "claude_code", session_id: `sess-${short}`, short_id: short,
      started_at: now - 3_600_000, updated_at: now - 3_600_000, message_count: 12, is_private: false, status: "active",
      owner_device_id: "box", project_path: "/home/ashot/src/acme", title: `Session ${short}`, ...extra,
    } as any);
    return { user, team, seat: await session("jxseat1"), spare: await session("jxspare") };
  });
  const role = await t.withIdentity({ subject: `${ids.user}|test` }).mutation(anyApi.orgRoles.create, { name: "Infra lead", handle: "infra", team_id: ids.team, provision: false });
  await t.mutation(anyApi.orgRoles.provision, { api_token: TOKEN, role_id: String(role._id), adopt_conversation_id: String(ids.seat) });
  await settle(t);

  const more = await t.run(async (ctx) => {
    // The person cancelled the role's check and paused its needs-input trigger.
    const own = (await ctx.db.query("agent_tasks").collect()).filter((r) => String(r.role_id ?? "") === String(role._id));
    const check = own.find((r) => r.schedule_type === "recurring")!;
    const waiting = own.find((r) => r.schedule_type === "event")!;
    await ctx.db.patch(check._id, { status: "completed" });
    await ctx.db.patch(waiting._id, { status: "paused" });

    // Two of three are turns in the seat; the third is a --spawn that reports to it.
    const arm = (i: number, fields: Record<string, unknown>) => ctx.db.insert("agent_tasks", {
      user_id: ids.user, short_id: `tr-${1_000 + i}`, prompt: `${i}. ${PROMPT}`, mode: "apply", retry_count: 0, created_at: now - i, updated_at: now - i,
      created_by_conversation_id: ids.seat,
      ...(i % 3 === 2 ? { target_conversation_id: ids.seat } : { originating_conversation_id: ids.seat }),
      ...fields,
    } as any);
    const kinds = [
      { schedule_type: "recurring", interval_ms: 3_600_000, run_at: now + 3_600_000 },
      { schedule_type: "once", run_at: now + 7_200_000 },
      { schedule_type: "event", event_filter: { event_type: "pr_comment" } },
    ];
    for (let i = 0; i < size.finished; i++) {
      await arm(i, { title: `Finished ${i}`, schedule_type: "once", run_at: now - 86_400_000, status: ["completed", "failed", "cancelled"][Math.floor(i / 3) % 3], run_count: 1, last_run_at: now - 86_000_000, last_run_summary: REPORT_TEXT });
    }
    for (let i = 0; i < (opts.spareHistory ?? 0); i++) {
      await arm(20_000 + i, { title: `Spare finished ${i}`, schedule_type: "once", run_at: now - 86_400_000, status: "completed", run_count: 1, last_run_summary: REPORT_TEXT, target_conversation_id: undefined, originating_conversation_id: ids.spare, created_by_conversation_id: ids.spare });
    }
    for (let i = 0; i < size.live; i++) {
      const status = LIVE[Math.floor(i / 3) % 3];
      await arm(10_000 + i, {
        title: `Watch ${i}`, ...kinds[Math.floor(i / 9) % 3], status, run_count: 3, last_run_summary: REPORT_TEXT,
        ...(status === "running" ? { lease_holder: "box", lease_expires_at: now + 3_600_000 } : {}),
      });
    }
    for (let i = 0; i < size.messages; i++) await ctx.db.insert("messages", { conversation_id: ids.seat, role: i % 2 ? "assistant" : "user", content: `${i}. ${PROMPT}${REPORT_TEXT}`, timestamp: now - 3_600_000 - i * 1_000 } as any);
    const queued = await ctx.db.insert("pending_messages", { conversation_id: ids.seat, from_user_id: ids.user, owner_user_id: ids.user, content: "look at the deploy", status: "pending", human: true, created_at: now, retry_count: 0 } as any);
    const worker = await ctx.db.insert("conversations", {
      user_id: ids.user, team_id: ids.team, session_id: "sess-worker", short_id: "jxwork1", agent_type: "claude_code", status: "active", message_count: 4, started_at: 1, updated_at: 1,
      parent_conversation_id: ids.seat, is_subagent: true, parent_released_at: 1,
    } as any);
    await ctx.db.patch(ids.seat, { armed_trigger_kind: "standing", parked_wake_kind: "spawn", has_pending_messages: true });
    return { check: check._id, waiting: waiting._id, queued, worker, anchor: (await ctx.db.get(role._id as any) as any).anchor_id };
  });
  return { t, role: role._id as any, ...ids, ...more, before: await rows(t), workerBefore: await t.run((ctx) => ctx.db.get(more.worker)) };
}
type Seat = Awaited<ReturnType<typeof seat>>;

const rows = async (t: any): Promise<Map<string, any>> => new Map((await t.run((ctx: any) => ctx.db.query("agent_tasks").collect())).map((r: any) => [String(r._id), r]));
const get = (s: Seat, id: any): Promise<any> => s.t.run((ctx: any) => ctx.db.get(id));
const killsOf = (s: Seat, id: any): Promise<number> => s.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect())
  .filter((c: any) => c.command === "kill_session" && JSON.parse(c.args).conversation_id === String(id)).length);

/** Run what the call scheduled for now, and what that schedules in turn. */
async function settle(t: any) {
  for (let i = 0; i < 2_000; i++) {
    await t.finishInProgressScheduledFunctions();
    const due = await t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((f: any) => f.state.kind === "inProgress" || (f.state.kind === "pending" && f.scheduledTime <= Date.now() + 1_000)).length);
    if (!due) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("scheduled functions never settled");
}

async function measured<T>(s: Seat, call: () => Promise<T>, opts: { cutScheduled?: boolean; failAt?: FailAt } = {}): Promise<{ out: T; meter: Meter }> {
  const meter: Meter = { txs: [], cutScheduled: !!opts.cutScheduled, failAt: opts.failAt };
  const out = await scopes.run({ meter, scheduled: false, txs: new Map() }, call);
  await settle(s.t);
  return { out, meter };
}

const MOVES = {
  "restart --fresh": (s: Seat) => s.t.mutation(anyApi.orgRoles.restart, { api_token: TOKEN, role_id: String(s.role), fresh: true }),
  "adopt": (s: Seat) => s.t.mutation(anyApi.orgRoles.adopt, { api_token: TOKEN, role_id: String(s.role), session: "jxspare" }),
  "handoff": (s: Seat) => s.t.action(anyApi.handoff.start, { api_token: TOKEN, conversation_id: "jxseat1" }),
} as const;
const STOPS = {
  "role retire": (s: Seat) => s.t.mutation(anyApi.orgRoles.retire, { api_token: TOKEN, role_id: String(s.role) }),
  "anchor rm": (s: Seat) => s.t.mutation(anyApi.anchors.decommissionAnchor, { api_token: TOKEN, anchor_id: s.anchor }),
} as const;

const seatNow = (s: Seat): Promise<any> => s.t.run(async (ctx: any) => (await ctx.db.get((await ctx.db.get(s.role)).anchor_id)).conversation_id);

/** A trigger without what a move may change: where it points, and when it was touched. */
function settings(row: any) {
  const { updated_at: _u, touched_at: _t, hosted_home: _h, ...rest } = row;
  for (const k of POINTERS) delete rest[k];
  return rest;
}
/** Where a trigger pointed at the old seat, and where it points now. */
const pointing = (row: any, id: any) => POINTERS.filter((k) => String(row[k] ?? "") === String(id));

/** Ids of the triggers that differ from what `want` says, so a failure names
 *  them and not three thousand rows. */
const wrong = (s: Seat, after: Map<string, any>, pick: (row: any) => boolean, ok: (was: any, is: any) => boolean) =>
  [...s.before.values()].filter(pick).filter((was) => !after.has(String(was._id)) || !ok(was, after.get(String(was._id)))).map((was) => `${was.title} (${was.status} -> ${after.get(String(was._id))?.status})`);
const isLive = (row: any) => LIVE.includes(row.status);

/** What parks a session here, worked out from the rows: a --spawn trigger it
 *  created that is scheduled or running (lib/parkedWake.ts). */
const spawnWake = (after: Map<string, any>, id: any) =>
  [...after.values()].some((r) => String(r.created_by_conversation_id ?? "") === String(id) && !r.originating_conversation_id && ["scheduled", "running"].includes(r.status)) ? "spawn" : "none";

function expectWithinBudget(name: string, size: Size, meter: Meter) {
  if (REPORT) {
    console.log(`\n== ${name}, ${size.finished} finished and ${size.live} live triggers`);
    for (const tx of [...meter.txs].sort((a, b) => b.bytes - a.bytes).slice(0, 2)) console.log(describeTx(tx));
  }
  const top = heaviest(meter);
  if (top.bytes > READ_BUDGET) throw new Error(`Over the ${mib(READ_BUDGET)} read budget\n${describeTx(top)}`);
}

beforeAll(() => { convexTest(schema, allModules); installMeter(); });
afterAll(() => uninstall());

for (const [label, size] of [["small", SMALL], ["long", LONG]] as const) {
  describe(`a seat with a ${label} history`, () => {
    for (const [name, move] of Object.entries(MOVES)) {
      test(`${name}: every live trigger ends on the new seat as it stood`, async () => {
        const s = await seat(size);
        const { meter } = await measured(s, () => move(s) as Promise<any>);
        const to = await seatNow(s);
        expect(String(to)).not.toBe(String(s.seat));
        const after = await rows(s.t);

        expect(wrong(s, after, isLive, (was, is) => Bun.deepEquals(settings(is), settings(was)) && !pointing(is, s.seat).length && Bun.deepEquals(pointing(is, to), pointing(was, s.seat)))).toEqual([]);
        // Finished ones are the old thread's history, untouched.
        expect(wrong(s, after, (r) => !isLive(r) && !r.role_id, (was, is) => Bun.deepEquals(is, was))).toEqual([]);
        // The role's own: the cancelled check moved and stayed cancelled, and nothing was armed twice.
        expect(after.get(String(s.check))).toMatchObject({ status: "completed", originating_conversation_id: to });
        expect(after.get(String(s.waiting))).toMatchObject({ status: "paused", originating_conversation_id: to });
        expect([...after.values()].filter((r) => r.role_id && !s.before.has(String(r._id))).map((r) => r.title)).toEqual([]);

        // The old seat is stopped and rests on nothing; the new one is home to the triggers.
        expect(await killsOf(s, s.seat)).toBeGreaterThan(0);
        expect(await get(s, s.seat)).toMatchObject({ status: "completed", persistent: false });
        expect((await get(s, s.seat)).armed_trigger_kind ?? "none").toBe("none");
        expect((await get(s, to)).armed_trigger_kind).toBe("standing");
        // The --spawn triggers' wake moved with them.
        expect([spawnWake(s.before, s.seat), spawnWake(after, s.seat), spawnWake(after, to)]).toEqual(["spawn", "none", "spawn"]);
        expect((await get(s, s.seat)).parked_wake_kind ?? "none").toBe("none");
        expect((await get(s, to)).parked_wake_kind).toBe("spawn");
        expect((await get(s, s.queued))).toMatchObject({ conversation_id: to, status: "pending" });
        // The released worker runs on.
        expect(await get(s, s.worker)).toEqual(s.workerBefore);
        expect(await killsOf(s, s.worker)).toBe(0);

        expectWithinBudget(name, size, meter);
      }, 600_000);
    }

    for (const [name, stop] of Object.entries(STOPS)) {
      test(`${name}: the seat's live triggers stop, and its history is left alone`, async () => {
        const s = await seat(size);
        const { meter } = await measured(s, () => stop(s) as Promise<any>);
        const after = await rows(s.t);
        const inSeat = (r: any) => String(r.originating_conversation_id ?? "") === String(s.seat);
        // A retired role's triggers are cancelled for good; a killed session's come back with a restore.
        expect(wrong(s, after, (r) => isLive(r) && inSeat(r), (_was, is) => (name === "role retire" ? is.status === "cancelled" : is.status === "completed" && is.canceled_on_kill_at > 0))).toEqual([]);
        // A --spawn trigger's runs are sessions of their own: it stays armed.
        expect(wrong(s, after, (r) => !isLive(r) || !inSeat(r), (was, is) => Bun.deepEquals(is, was))).toEqual([]);
        expect(await killsOf(s, s.seat)).toBeGreaterThan(0);
        expect((await get(s, s.seat)).status).toBe("completed");
        expect((await get(s, s.seat)).armed_trigger_kind ?? "none").toBe("none");
        expect((await get(s, s.seat)).parked_wake_kind ?? "none").toBe(spawnWake(after, s.seat));
        expect((await get(s, s.anchor)).status).toBe("decommissioned");
        expect((await get(s, s.queued)).status).toBe("cancelled");
        expect(await get(s, s.worker)).toEqual(s.workerBefore);
        expect(await killsOf(s, s.worker)).toBe(0);

        expectWithinBudget(name, size, meter);
      }, 600_000);
    }
  });
}

// The move is one transaction. A failure anywhere in it, half way through the
// triggers or once they have all moved, puts everything back.
const tables = ["agent_tasks", "conversations", "anchors", "org_roles", "org_changes", "pending_messages", "daemon_commands"];
const world = (s: Seat): Promise<any[]> => Promise.all(tables.map((name) => s.t.run((ctx: any) => ctx.db.query(name).collect())));
for (const [name, move] of Object.entries(MOVES)) {
  for (const [when, failAt] of [["half way through the triggers", { table: "agent_tasks", write: 100 }], ["after the triggers, at the queued message", { table: "pending_messages", write: 1 }]] as const) {
    test(`${name} failing ${when} moves nothing and leaves the old seat running`, async () => {
      const s = await seat(LONG);
      const before = await world(s);
      await expect(measured(s, () => move(s) as Promise<any>, { failAt: { ...failAt } })).rejects.toThrow(`injected failure at a ${failAt.table} write`);
      await settle(s.t);
      const after = await world(s);
      expect(tables.filter((_, i) => !Bun.deepEquals(after[i], before[i]))).toEqual([]);
      expect(String(await seatNow(s))).toBe(String(s.seat));
      expect(await get(s, s.seat)).toMatchObject({ status: "active", persistent: true, standing_role_id: s.role });
      expect(await killsOf(s, s.seat)).toBe(0);
    }, 600_000);
  }
}

test("a restart needs nothing it schedules: with every later step lost, the triggers have still moved", async () => {
  const s = await seat(LONG);
  const quiet = console.error;
  console.error = () => {};
  try { await measured(s, () => MOVES["restart --fresh"](s) as Promise<any>, { cutScheduled: true }); } finally { console.error = quiet; }
  const after = await rows(s.t);
  const to = await seatNow(s);
  expect(String(to)).not.toBe(String(s.seat));
  expect(wrong(s, after, isLive, (was, is) => Bun.deepEquals(settings(is), settings(was)) && !pointing(is, s.seat).length && Bun.deepEquals(pointing(is, to), pointing(was, s.seat)))).toEqual([]);
}, 600_000);

test("adopting a session with a long history of its own stays inside the budget", async () => {
  const s = await seat(LONG, { spareHistory: 3_000 });
  const { meter } = await measured(s, () => MOVES.adopt(s) as Promise<any>);
  expect(String(await seatNow(s))).toBe(String(s.spare));
  expectWithinBudget("adopt onto a long history", LONG, meter);
}, 600_000);

test("the read meter counts the rows an index serves, not the rows a query returns", async () => {
  const t = convexTest(schema, allModules);
  const users = await t.run(async (ctx) => {
    const ids = [await ctx.db.insert("users", { name: "A" }), await ctx.db.insert("users", { name: "B" })];
    for (let i = 0; i < 40; i++) await ctx.db.insert("agent_tasks", { user_id: ids[i < 30 ? 0 : 1], title: `T${i}`, prompt: "p".repeat(5_000), schedule_type: "once", mode: "apply", status: "completed", retry_count: 0, run_count: 0, created_at: i } as any);
    return ids;
  });
  const size = getDocumentSize((await t.run((ctx) => ctx.db.query("agent_tasks").first())) as any);
  const reads = async (ask: (q: any, db: any) => Promise<any>) => {
    const meter: Meter = { txs: [], cutScheduled: false };
    await scopes.run({ meter, scheduled: false, txs: new Map() }, () => t.run(async (ctx: any) => {
      await ask(ctx.db.query("agent_tasks").withIndex("by_user_status", (q: any) => q.eq("user_id", users[0])), ctx.db);
      return null;
    }));
    const all = meter.txs.flatMap((tx) => [...tx.by.values()]);
    const rowsRead = all.reduce((n, r) => n + r.rows, 0);
    // Titles run from T0 to T39, so a row's size may differ by a byte.
    expect(Math.abs(meter.txs.reduce((n, tx) => n + tx.bytes, 0) - rowsRead * size)).toBeLessThanOrEqual(rowsRead);
    return rowsRead;
  };
  const titled = (n: number) => (q: any) => q.eq(q.field("title"), `T${n}`);
  expect(await reads((q) => q.collect())).toBe(30);
  expect(await reads((q) => q.take(5))).toBe(5);
  // One row back, thirty read; stopping at the tenth reads ten.
  expect(await reads((q) => q.filter(titled(9)).collect())).toBe(30);
  expect(await reads((q) => q.filter(titled(9)).first())).toBe(10);
  // None back, all read.
  expect(await reads((q) => q.filter(titled(99)).collect())).toBe(30);
  expect(await reads(async (q, db) => db.patch((await q.first())._id, { title: "T0" }))).toBe(2);
});
