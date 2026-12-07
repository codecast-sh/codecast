// ── In-memory Convex-ish DB ──────────────────────────────────────────────────
// A small fake `ctx.db` that's faithful enough to run the REAL send / poll / claim / heal code
// end-to-end across two users and a team. withIndex ignores the index NAME and matches on the
// eq/gt constraints the query builder declares — equivalent to the real index for these queries.
// We deliberately never pass client_id, so enqueue's `.filter()` dedup branch is never taken
// (the fake's query chain doesn't implement .filter).

type Rec = Record<string, any>;

export function createDb(seed: Record<string, Rec[]>) {
  const tables: Record<string, Rec[]> = {};
  const counters: Record<string, number> = {};
  for (const [table, rows] of Object.entries(seed)) {
    tables[table] = rows.map((r) => ({ ...r }));
  }

  const allRows = () => Object.values(tables).flat();

  const db = {
    async get(id: string) {
      return allRows().find((r) => r._id === id) ?? null;
    },
    async insert(table: string, doc: Rec) {
      counters[table] = (counters[table] ?? 0) + 1;
      const _id = `${table}_${counters[table]}`;
      const row = { _id, ...doc };
      (tables[table] ??= []).push(row);
      return _id;
    },
    async patch(id: string, patch: Rec) {
      const row = allRows().find((r) => r._id === id);
      if (!row) throw new Error(`patch: no row ${id}`);
      Object.assign(row, patch);
    },
    query(table: string) {
      const constraints: Array<{ field: string; op: "eq" | "gt" | "lt"; val: any }> = [];
      const q: any = {
        eq(field: string, val: any) {
          constraints.push({ field, op: "eq", val });
          return q;
        },
        gt(field: string, val: any) {
          constraints.push({ field, op: "gt", val });
          return q;
        },
        lt(field: string, val: any) {
          constraints.push({ field, op: "lt", val });
          return q;
        },
      };
      const run = () =>
        (tables[table] ?? []).filter((r) =>
          constraints.every((c) =>
            c.op === "eq"
              ? String(r[c.field]) === String(c.val)
              : c.op === "gt" ? (r[c.field] ?? -Infinity) > c.val : (r[c.field] ?? Infinity) < c.val
          )
        );
      let descending = false;
      const ordered = () => (descending ? [...run()].reverse() : run());
      const chain = {
        withIndex(_name: string, builder: (q: any) => unknown) {
          builder(q);
          return chain;
        },
        order(dir: "asc" | "desc") {
          descending = dir === "desc";
          return chain;
        },
        async collect() {
          return ordered();
        },
        async first() {
          return ordered()[0] ?? null;
        },
        async take(n: number) {
          return ordered().slice(0, n);
        },
      };
      return chain;
    },
  };
  return { ctx: { db }, db, tables };
}

// Shared world: Alice and Bob are on team T. Bob has a shared session (convBob) and a private one
// (convBobPriv). Alice has her own session (convAlice) that she sends FROM. Carol is a stranger.
export function world(opts: { bobLive?: boolean; bobIdle?: boolean; bobDaemonOnline?: boolean; now: number } = { now: 1_000_000_000_000 }) {
  const now = opts.now;
  const heartbeat = opts.bobLive === false ? now - 10 * 60_000 : now - 5_000;
  return createDb({
    users: [
      { _id: "uAlice" },
      { _id: "uBob" },
      { _id: "uCarol" },
      { _id: "uBot", name: "Mr Bot", is_bot: true },
      { _id: "uBot2", name: "Other Bot", is_bot: true },
    ],
    teams: [{ _id: "tA" }],
    team_memberships: [
      { _id: "mAlice", user_id: "uAlice", team_id: "tA", visibility: "full" },
      { _id: "mBob", user_id: "uBob", team_id: "tA", visibility: "full" },
      { _id: "mBot", user_id: "uBot", team_id: "tA", visibility: "full" },
      { _id: "mBot2", user_id: "uBot2", team_id: "tA", visibility: "full" },
    ],
    conversations: [
      { _id: "convAlice", user_id: "uAlice", short_id: "jxalice", session_id: "sess-alice", is_private: true, status: "active" },
      { _id: "convBob", user_id: "uBob", team_id: "tA", short_id: "jxbob01", session_id: "sess-bob", is_private: false, status: "active", owner_device_id: "devBob" },
      { _id: "convBobPriv", user_id: "uBob", team_id: "tA", short_id: "jxbobpv", session_id: "sess-bobpv", is_private: true, status: "active" },
      { _id: "convCarol", user_id: "uCarol", short_id: "jxcarol", session_id: "sess-carol", is_private: true, status: "active" },
      // Bot-run, no human starter — the only shape a teammate send may auto-claim.
      { _id: "convBotRun", user_id: "uBot", team_id: "tA", short_id: "jxbotrn", session_id: "sess-botrun", is_private: false, status: "active" },
    ],
    managed_sessions: [
      {
        _id: "msBob",
        user_id: "uBob",
        conversation_id: "convBob",
        session_id: "sess-bob",
        last_heartbeat: heartbeat,
        agent_status: opts.bobIdle === false ? "busy" : "idle",
      },
    ],
    devices: opts.bobDaemonOnline === undefined ? [] : [
      { _id: "dBob", user_id: "uBob", device_id: "devBob", last_seen: opts.bobDaemonOnline ? now - 10_000 : now - 10 * 60_000 },
    ],
    pending_messages: [],
  });
}
