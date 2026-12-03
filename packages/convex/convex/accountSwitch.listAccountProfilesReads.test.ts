import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { listAccountProfiles } from "./accountSwitch";

// listAccountProfiles timed out on /inbox (Convex's 1s query limit, eg-6056).
// Its spend-cap pass reads up to 50 parked conversations and the last 20
// messages of each: about a thousand documents. The query ran that pass once
// itself and again inside poolUsageOverlay for every device it shows, so a user
// with a handful of machines and a backlog of parked sessions read the same
// tails over and over. The pass depends only on the user, never on a device:
// it must run once per call however many devices there are.

const USER = "users_me";
const NOW = Date.now();
const DAY = 24 * 3600_000;
const DEVICES = 6;
const PARKED = 50;
const TAIL = 20;

function fixture() {
  const devices = Array.from({ length: DEVICES }, (_, i) => ({
    _id: `d_${i}`, user_id: USER, device_id: `machine-${i}`, last_seen: NOW, is_remote: i > 0,
    cc_accounts: {
      active_email: "me@x.com",
      profiles: [{ name: "me", email: "me@x.com", usage: { fetched_at: NOW, weekly: { percent: 40, resets_at: NOW + 3 * DAY } } }],
    },
  }));
  const conversations = Array.from({ length: PARKED }, (_, i) => ({
    _id: `c_${i}`, user_id: USER, pending_api_error: true, pending_api_error_kind: "limit", updated_at: NOW - i,
  }));
  const messages = conversations.flatMap((c) =>
    Array.from({ length: TAIL }, (_, j) => ({
      _id: `${c._id}_m${j}`, conversation_id: c._id, role: "user", content: "hello", timestamp: NOW - j * 1000,
    })));
  return makeFakeDb({ users: [{ _id: USER }], devices, conversations, messages });
}

// Count each table a query starts on, passing every call through.
function counting(db: any) {
  const reads = new Map<string, number>();
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") return (table: string) => { reads.set(table, (reads.get(table) ?? 0) + 1); return target.query(table); };
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db: wrapped, reads };
}

describe("listAccountProfiles stays inside the 1s query budget", () => {
  test("reads the parked sessions' tails once, not once per device", async () => {
    const { db, reads } = counting(fixture());
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) } };
    const out = await (listAccountProfiles as any)._handler(ctx, {});
    expect(out.devices).toHaveLength(DEVICES);
    // At most one spend-cap pass: one conversations scan, one tail read per parked session.
    expect(reads.get("conversations") ?? 0).toBeLessThanOrEqual(1);
    expect(reads.get("messages") ?? 0).toBeLessThanOrEqual(PARKED);
  });
});
