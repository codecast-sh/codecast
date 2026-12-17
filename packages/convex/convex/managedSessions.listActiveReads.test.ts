import { describe, expect, test } from "bun:test";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";
import { HIBERNATED_SESSIONS_CAP, LIVE_SESSIONS_CAP, performListActiveSessions } from "./managedSessionsList";
import { legacyListActiveSessions } from "./managedSessionsList.legacy.testkit";

// listActiveSessions (the /sessions page) read every live and every hibernated
// managed_session uncapped, then a conversation, an insight and a metric for
// each. An account with ~1000+ parked rows passed Convex's 4096-document read
// limit and the page failed with "Too many reads in a single function
// execution" (eg-6531, ct-113163). One execution must stay under that limit
// however many sessions the person has parked.

const USER = "users_me" as any;
const NOW = Date.now();
const PARKED = 1500;
const LIVE = 20;
// Convex allows 4096 reads (db.get and db.query calls) in one execution, and
// 32,000 documents (128,000 on codecast.sh).
const CONVEX_READ_LIMIT = 4096;
const CONVEX_DOCUMENT_LIMIT = 32_000;

// Counts every read that hands back a result, and the documents in it.
function countingDb(db: any) {
  let docs = 0;
  let calls = 0;
  const count = (v: any) => {
    calls++;
    if (Array.isArray(v)) docs += v.length;
    else if (v && typeof v === "object") docs += Array.isArray(v.page) ? v.page.length : 1;
    return v;
  };
  const wrap = (q: any): any => new Proxy(q, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      return (...args: any[]) => {
        const out = value.apply(target, args);
        if (out && typeof out.then === "function") return out.then(count);
        return out && typeof out === "object" ? wrap(out) : out;
      };
    },
  });
  return { db: wrap(db), reads: () => calls, docs: () => docs };
}

// `live` rows heartbeating now, `parked` hibernated rows hibernated 5 days ago
// (row i later than row i+1, so lower index = more recently hibernated). A
// parked row is created in the reverse order of its hibernation, so creation
// order and hibernation order disagree, as they do in real accounts. With
// `parkedBeating`, parked rows heartbeat now as well, as they do while the
// daemon runs (it keeps every parked session on its heartbeat list), and
// more recently than the working ones.
function fixture(live: number, parked: number, parkedBeating = false) {
  const managed_sessions: any[] = [];
  const conversations: any[] = [];
  const session_insights: any[] = [];
  const session_metrics: any[] = [];
  const add = (i: number, isParked: boolean) => {
    const conv = `conversations_${i}`;
    managed_sessions.push({
      _id: `managed_sessions_${i}`, session_id: `sess${i}`, conversation_id: conv, user_id: USER,
      pid: 100 + i, started_at: NOW - 10 * 86_400_000,
      last_heartbeat: !isParked ? NOW - i : parkedBeating ? NOW : NOW - 5 * 86_400_000 - i,
      ...(isParked ? { agent_status: "hibernated", hibernated_at: NOW - 5 * 86_400_000 - i } : { agent_status: "working" }),
    });
    conversations.push({ _id: conv, user_id: USER, title: `Session ${i}`, updated_at: NOW - i, ...(i % 7 === 0 ? { inbox_killed_at: NOW - 1 } : {}) });
    session_insights.push({ _id: `session_insights_${i}`, conversation_id: conv, headline: `h${i}` });
    session_metrics.push({ _id: `session_metrics_${i}`, session_id: `sess${i}`, collected_at: NOW - i, cpu: i, memory: 1, pid_count: 1 });
  };
  for (let i = 0; i < live; i++) add(i, false);
  for (let i = live + parked - 1; i >= live; i--) add(i, true);
  return { managed_sessions, conversations, session_insights, session_metrics };
}

async function list(live: number, parked: number, parkedBeating = false) {
  const { db, reads, docs } = countingDb(makeFakeDb(fixture(live, parked, parkedBeating), { indexes: schemaIndexes(schema as any) }));
  const rows = await performListActiveSessions({ db } as any, USER);
  return { rows, reads: reads(), docs: docs() };
}

describe("listActiveSessions reads", () => {
  test(`an account with ${PARKED} parked sessions stays under Convex's read limit`, async () => {
    const { rows, reads } = await list(LIVE, PARKED);
    // Every live session is still on the page.
    const ids = new Set(rows.map((r: any) => r.session_id));
    for (let i = 0; i < LIVE; i++) expect(ids.has(`sess${i}`)).toBe(true);
    expect(reads).toBeLessThan(CONVEX_READ_LIMIT);
  });

  test("parked sessions that still heartbeat never push a working session off the page", async () => {
    const { rows, reads, docs } = await list(LIVE, 1000, true);
    const ids = new Set(rows.map((r: any) => r.session_id));
    for (let i = 0; i < LIVE; i++) expect(ids.has(`sess${i}`)).toBe(true);
    // Parked rows come only from the hibernated read, so its cap and its mark hold.
    expect(rows.filter((r: any) => r.agent_status === "hibernated").length).toBe(HIBERNATED_SESSIONS_CAP);
    expect(rows.filter((r: any) => r.older_hibernated_omitted).length).toBe(1);
    expect(reads).toBeLessThan(CONVEX_READ_LIMIT);
    expect(docs).toBeLessThan(CONVEX_DOCUMENT_LIMIT);
  });

  test("a live session that never reported a status is still listed", async () => {
    const data = fixture(3, 0);
    delete data.managed_sessions[1].agent_status;
    const rows = await performListActiveSessions({ db: makeFakeDb(data, { indexes: schemaIndexes(schema as any) }) } as any, USER);
    expect(rows.map((r: any) => r.session_id).sort()).toEqual(["sess0", "sess1", "sess2"]);
  });

  test("3000 hibernated and 600 live: every live row listed whole, reads under the limit", async () => {
    const { rows, reads } = await list(600, 3000);
    expect(reads).toBeLessThan(CONVEX_READ_LIMIT);
    const byId = new Map(rows.map((r: any) => [r.session_id, r]));
    for (let i = 0; i < 600; i++) {
      const row: any = byId.get(`sess${i}`);
      expect(row?.conversation_title).toBe(`Session ${i}`);
      expect(row?.is_killed).toBe(i % 7 === 0);
      expect(row?.current_cpu).toBe(i);
    }
  });

  test("the read count is set by the caps, not by the account's size", async () => {
    const atCap = await list(LIVE_SESSIONS_CAP, HIBERNATED_SESSIONS_CAP + 1);
    const tenTimes = await list(10 * LIVE_SESSIONS_CAP, 10 * HIBERNATED_SESSIONS_CAP);
    expect(tenTimes.reads).toBe(atCap.reads);
    expect(tenTimes.docs).toBe(atCap.docs);
    expect(tenTimes.reads).toBeLessThan(CONVEX_READ_LIMIT);
    expect(tenTimes.rows.length).toBe(LIVE_SESSIONS_CAP + HIBERNATED_SESSIONS_CAP);
  });

  test("past the cap, the most recently hibernated are kept and the oldest kept is marked", async () => {
    const { rows } = await list(5, HIBERNATED_SESSIONS_CAP + 50);
    const hibernated = rows.filter((r: any) => r.agent_status === "hibernated");
    expect(hibernated.length).toBe(HIBERNATED_SESSIONS_CAP);
    // Rows 5 .. 5+cap-1 are the newest hibernations.
    expect(new Set(hibernated.map((r: any) => r.session_id)))
      .toEqual(new Set(Array.from({ length: HIBERNATED_SESSIONS_CAP }, (_, k) => `sess${5 + k}`)));
    const marked = rows.filter((r: any) => r.older_hibernated_omitted);
    expect(marked.map((r: any) => r.session_id)).toEqual([`sess${5 + HIBERNATED_SESSIONS_CAP - 1}`]);
  });

  test("an account under the caps gets exactly the answer the uncapped read gave", async () => {
    const data = () => makeFakeDb(fixture(12, 30), { indexes: schemaIndexes(schema as any) });
    const now = await performListActiveSessions({ db: data() } as any, USER);
    const before = await legacyListActiveSessions({ db: data() } as any, USER);
    expect(now.length).toBe(42);
    expect(now).toEqual(before);
    expect(now.some((r: any) => "older_hibernated_omitted" in r)).toBe(false);
  });
});
