import { describe, expect, test } from "bun:test";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";
import { performListActiveSessions } from "./managedSessionsList";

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
const CONVEX_READ_LIMIT = 4096;

// Counts every document a read hands back, as Convex does.
function countingDb(db: any) {
  let docs = 0;
  const count = (v: any) => {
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
  return { db: wrap(db), reads: () => docs };
}

function fixture() {
  const managed_sessions: any[] = [];
  const conversations: any[] = [];
  const session_insights: any[] = [];
  const session_metrics: any[] = [];
  const add = (i: number, parked: boolean) => {
    const conv = `conversations_${i}`;
    managed_sessions.push({
      _id: `managed_sessions_${i}`, session_id: `sess${i}`, conversation_id: conv, user_id: USER,
      pid: 100 + i, started_at: NOW - 10 * 86_400_000,
      last_heartbeat: parked ? NOW - 5 * 86_400_000 - i : NOW - i,
      ...(parked ? { agent_status: "hibernated", hibernated_at: NOW - 5 * 86_400_000 - i } : { agent_status: "working" }),
    });
    conversations.push({ _id: conv, user_id: USER, title: `Session ${i}`, updated_at: NOW - i });
    session_insights.push({ _id: `session_insights_${i}`, conversation_id: conv, headline: `h${i}` });
    session_metrics.push({ _id: `session_metrics_${i}`, session_id: `sess${i}`, collected_at: NOW - i, cpu: 1, memory: 1, pid_count: 1 });
  };
  for (let i = 0; i < LIVE; i++) add(i, false);
  for (let i = LIVE; i < LIVE + PARKED; i++) add(i, true);
  return { managed_sessions, conversations, session_insights, session_metrics };
}

describe("listActiveSessions reads", () => {
  test(`an account with ${PARKED} parked sessions stays under Convex's read limit`, async () => {
    const { db, reads } = countingDb(makeFakeDb(fixture(), { indexes: schemaIndexes(schema as any) }));
    const rows = await performListActiveSessions({ db } as any, USER);
    // Every live session is still on the page.
    const ids = new Set(rows.map((r: any) => r.session_id));
    for (let i = 0; i < LIVE; i++) expect(ids.has(`sess${i}`)).toBe(true);
    expect(reads()).toBeLessThan(CONVEX_READ_LIMIT);
  });
});
