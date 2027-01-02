// Shared fixture for the Live Activity suites: an in-memory Convex-ish ctx,
// a seeded world for one user, and the clock and relay env helpers. Two dots
// in the name keep the Convex bundler from deploying it.
import { afterEach } from "bun:test";

// ── In-memory Convex-ish ctx ─────────────────────────────────────────────────
// Same pattern as notifications.needsInput.test.ts, plus the one range shape
// the live-session read uses (`by_user_heartbeat`: eq + gt).

export type Rec = Record<string, any>;

export function createCtx(seed: Record<string, Rec[]>) {
  const tables: Record<string, Rec[]> = {};
  const counters: Record<string, number> = {};
  for (const [table, rows] of Object.entries(seed)) tables[table] = rows.map((r) => ({ ...r }));
  const allRows = () => Object.values(tables).flat();

  const db = {
    async get(id: string) {
      return allRows().find((r) => r._id === id) ?? null;
    },
    async insert(table: string, doc: Rec) {
      counters[table] = (counters[table] ?? 0) + 1;
      const _id = `${table}_${counters[table]}`;
      (tables[table] ??= []).push({ _id, _creationTime: Date.now(), ...doc });
      return _id;
    },
    async patch(id: string, patch: Rec) {
      const row = allRows().find((r) => r._id === id);
      if (!row) throw new Error(`patch: no row ${id}`);
      for (const [k, val] of Object.entries(patch)) {
        if (val === undefined) delete row[k];
        else row[k] = val;
      }
    },
    async delete(id: string) {
      for (const rows of Object.values(tables)) {
        const i = rows.findIndex((r) => r._id === id);
        if (i !== -1) return void rows.splice(i, 1);
      }
      throw new Error(`delete: no row ${id}`);
    },
    query(table: string) {
      const preds: Array<(r: Rec) => boolean> = [];
      const q: any = {
        eq(field: string, val: any) {
          preds.push((r) => String(r[field]) === String(val));
          return q;
        },
        gt(field: string, val: any) {
          preds.push((r) => (r[field] ?? -Infinity) > val);
          return q;
        },
        lt(field: string, val: any) {
          preds.push((r) => (r[field] ?? -Infinity) < val);
          return q;
        },
      };
      let desc = false;
      const filterQ = {
        field: (name: string) => ({ __field: name }),
        eq: (a: any, b: any) => ({ __eq: [a, b] }),
      };
      const operand = (r: Rec, x: any) => (x && typeof x === "object" && "__field" in x ? r[x.__field] : x);
      const run = () => {
        const rows = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)));
        if (desc) rows.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
        return rows;
      };
      const chain: any = {
        withIndex(_name: string, builder?: (qq: any) => unknown) {
          if (builder) builder(q);
          return chain;
        },
        filter(builder: (fq: any) => any) {
          const expr = builder(filterQ);
          preds.push((r) => String(operand(r, expr.__eq[0])) === String(operand(r, expr.__eq[1])));
          return chain;
        },
        order(dir: string) {
          desc = dir === "desc";
          return chain;
        },
        async collect() {
          return run();
        },
        async first() {
          return run()[0] ?? null;
        },
        async take(n: number) {
          return run().slice(0, n);
        },
      };
      return chain;
    },
  };

  const scheduled: Array<{ delay: number; fn: unknown; args: Rec }> = [];
  const scheduler = {
    async runAfter(delay: number, fn: unknown, args: Rec) {
      scheduled.push({ delay, fn, args });
    },
  };
  return { ctx: { db, scheduler }, tables, scheduled };
}

export const NOW = 1_754_000_000_000;
const realNow = Date.now;
const RELAY_ENV_KEYS = ["PUSH_RELAY_URL", "PUSH_RELAY_TOKEN", "PUSH_RELAY_FULL_CONTENT", "PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT"];
const originalRelayEnv = Object.fromEntries(RELAY_ENV_KEYS.map((key) => [key, process.env[key]]));
/** Call once at the top of a test file: puts the clock and the relay env back after each test. */
export function restoreClockAndRelayEnvAfterEach() {
  afterEach(() => {
    Date.now = realNow;
    for (const key of RELAY_ENV_KEYS) {
      if (originalRelayEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalRelayEnv[key];
    }
  });
}
export function freezeTime(at: number) {
  Date.now = () => at;
}

// The pushes the refresh handed to the scheduler (internal.liveActivity.push
// carries an `event`); the sweeps it armed carry a `due`.
export const pushes = (w: ReturnType<typeof createCtx>) => w.scheduled.filter((s) => s.args.event);
export const sweeps = (w: ReturnType<typeof createCtx>) => w.scheduled.filter((s) => s.args.due !== undefined);

export function world(over: {
  row?: Rec | null;
  sessions?: Rec[];
  conversations?: Rec[];
  messages?: Rec[];
  user?: Rec;
  presence?: Rec[];
  devices?: Rec[];
} = {}) {
  return createCtx({
    user_presence: over.presence ?? [],
    devices: over.devices ?? [],
    users: [{ _id: "u1", notifications_enabled: true, push_token: "tok", ...(over.user ?? {}) }],
    live_activities:
      over.row === null
        ? []
        : [
            {
              _id: "la1",
              user_id: "u1",
              environment: "sandbox",
              push_to_start_token: "start-token",
              updated_at: NOW - 100_000,
              ...(over.row ?? {}),
            },
          ],
    managed_sessions: over.sessions ?? [
      {
        _id: "ms1",
        user_id: "u1",
        session_id: "s1",
        conversation_id: "conv1",
        last_heartbeat: NOW - 5_000,
        agent_status: "working",
        agent_status_updated_at: NOW - 30_000,
      },
    ],
    conversations: over.conversations ?? [
      {
        _id: "conv1",
        _creationTime: NOW - 600_000,
        user_id: "u1",
        title: "Fix the parser",
        agent_type: "claude",
        project_path: "/Users/me/src/codecast",
        status: "active",
        message_count: 5,
        updated_at: NOW - 5_000,
        last_message_role: "assistant",
      },
    ],
    messages: over.messages ?? [
      { _id: "m1", conversation_id: "conv1", role: "assistant", content: "Working on it", timestamp: NOW - 5_000 },
    ],
    agent_tasks: [],
  });
}
