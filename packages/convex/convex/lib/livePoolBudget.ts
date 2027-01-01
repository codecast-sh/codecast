// The live pool reads one conversation per live session the scan did not
// return, and the AUQ probe one message per live child with an open status.
// Both grow with how many sessions the viewer's daemons beat, not with the
// inbox: on 2026-12-19 an account beating about 2,000 sessions (52 of them
// live in its inbox) pushed sessionsLiveness past Convex's 4,096-call limit,
// and every web overlay subscription on that account failed from 14:00 UTC.
// Each is capped, the most relevant first, and an overflow is named in
// `truncated` rather than failing the whole query.
export const LIVE_POOL_HYDRATE_BUDGET = 400;
export const CHILD_AUQ_PROBE_BUDGET = 150;

// Pending-decision ids first (they lift a row outright), then sessions with a
// non-idle status, newest status change first, then the rest by heartbeat.
export function prioritizeLivePoolIds(missing: string[], maps: { agentStatusMap: Map<string, unknown>; agentStatusUpdatedAtMap: Map<string, number>; lastHeartbeatMap: Map<string, number> }, extra: ReadonlySet<string>): string[] {
  const rank = (cid: string) => (extra.has(cid) ? 0 : (maps.agentStatusMap.get(cid) ?? "idle") !== "idle" ? 1 : 2);
  const at = (cid: string) => maps.agentStatusUpdatedAtMap.get(cid) ?? maps.lastHeartbeatMap.get(cid) ?? 0;
  return [...missing].sort((a, b) => rank(a) - rank(b) || at(b) - at(a));
}

// How often a large inbox run logs what it read, and what counts as large.
// The inbox queries take about 0.2 s per MB read (2026-12-31) and the largest
// account reads 14 MB of Convex's 16, while the function log gives one total.
const READ_SIZE_SAMPLE = 0.03;
const READ_SIZE_LOG_BYTES = 6_000_000;
const READ_MARK_EVERY = 40;
const READ_MARK_ROWS = 100;

// A get names no table, so its row does.
const tableOf = (row: any): string =>
  row?.session_id && row.message_count !== undefined ? "conversations"
    : row?.node_statuses ? "workflow_runs"
      : { ct: "tasks", pl: "plans", sd: "session_decisions" }[String(row?.short_id).split("-")[0]] ?? "other";

type ReadSize = { rows: number; bytes: number; againBytes: number };

/** The ctx, and on a sampled run one that tallies every read by table and
 *  index: rows, bytes, and the bytes of rows this run had read before. `log`
 *  writes sizes, counts and field names, never a value. Every 40th answer,
 *  and every one of 100 rows or more, also logs a mark with the calls started and answered so far: Date.now() stands
 *  still inside a query but a log line carries the real time, so the marks say
 *  which reads a run waits on. */
export function sampledReadSizes<C extends { db: any }>(ctx: C, label: string, sampled = Math.random() < READ_SIZE_SAMPLE, atLeast = READ_SIZE_LOG_BYTES): { ctx: C; log: () => void } {
  if (!sampled) return { ctx, log: () => {} };
  const reads = new Map<string, ReadSize>();
  const fields = new Map<string, number>();
  const seen = new Set<string>();
  let started = 0;
  let answered = 0;
  const note = (key: string, rows: any[]) => {
    const r = reads.get(key) ?? { rows: 0, bytes: 0, againBytes: 0 };
    reads.set(key, r);
    for (const row of rows) {
      let bytes = 0;
      for (const [k, v] of Object.entries(row)) {
        const size = k.length + (JSON.stringify(v)?.length ?? 0);
        bytes += size;
        if (key.startsWith("conversations")) fields.set(k, (fields.get(k) ?? 0) + size);
      }
      r.rows++;
      r.bytes += bytes;
      const id = String(row._id);
      if (seen.has(id)) r.againBytes += bytes;
      seen.add(id);
    }
  };
  const wrap = (target: any, key: string): any => new Proxy(target, {
    get(t, prop) {
      const value = t[prop];
      if (typeof value !== "function") return value;
      return (...args: any[]) => {
        const out = value.apply(t, args);
        const at = prop === "query" ? String(args[0]) : prop === "withIndex" ? `${key}.${String(args[0])}` : key;
        if (typeof out?.then === "function") {
          started++;
          return out.then((v: any) => {
            const rows = (Array.isArray(v) ? v : Array.isArray(v?.page) ? v.page : [v]).filter((x: any) => x?._id);
            const name = at || `${tableOf(rows[0])}.get`;
            note(name, rows);
            if (++answered % READ_MARK_EVERY === 0 || rows.length >= READ_MARK_ROWS) console.log(`readMark ${JSON.stringify([label, started, answered, name, rows.length])}`);
            return v;
          });
        }
        return out && typeof out === "object" ? wrap(out, at) : out;
      };
    },
  });
  return {
    ctx: { ...ctx, db: wrap(ctx.db, "") },
    log: () => {
      const all = [...reads.values()];
      if (all.reduce((n, r) => n + r.bytes, 0) < atLeast) return;
      const kb = (n: number) => Math.round(n / 1000);
      const top = [...fields].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([k, n]) => [k, kb(n)]);
      console.log(`readSizes ${JSON.stringify({ label, reads: [...reads].sort((a, b) => b[1].bytes - a[1].bytes).map(([k, r]) => [k, r.rows, kb(r.bytes), kb(r.againBytes)]), conversation_fields_kb: top })}`);
    },
  };
}
