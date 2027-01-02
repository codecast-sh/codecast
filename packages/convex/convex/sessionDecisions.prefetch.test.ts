import { describe, expect, test } from "bun:test";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";
import { getWithDocMany } from "./sessionDecisions";

// getWithDocMany prefetches the page of every decision a person's queue lists,
// up to 200 at once. An answered card checks whether its role earned a grant,
// which reads the category's 90-day answered history. Read once per decision,
// a queue of answered cards in one category read that history once per card:
// 17k documents and 40 MB a call in prod, past the query time limit.

const ME = "users_me" as any;
const N = 60;

function fixture() {
  const session_decisions: any[] = [];
  for (let i = 0; i < N; i++) {
    session_decisions.push({
      _id: `session_decisions_${i}`, conversation_id: "conversations_c", session_id: "s", user_id: ME,
      question: "q", options: [{ label: "A" }, { label: "B" }], blocking: true,
      created_at: Date.now() - i * 1000, status: "answered", category: "review",
      answered_by: { kind: "user", id: ME }, answer_index: 0, resolved_at: Date.now() - i * 1000,
    });
  }
  return { users: [{ _id: ME, name: "me" }], session_decisions };
}

function countCategoryReads(db: any) {
  let n = 0;
  const wrapQuery = (q: any) => new Proxy(q, {
    get(target, prop) {
      const value = target[prop];
      if (prop === "withIndex") return (name: string, ...rest: any[]) => {
        if (name === "by_category_status_created") n++;
        return value.call(target, name, ...rest);
      };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const wrapped = new Proxy(db, {
    get(target, prop) {
      const value = target[prop];
      if (prop === "query") return (table: string) => wrapQuery(value.call(target, table));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrapped, reads: () => n };
}

describe("getWithDocMany reads", () => {
  test("reads a category's agreement history once per call, not once per decision", async () => {
    const { db, reads } = countCategoryReads(makeFakeDb(fixture(), { indexes: schemaIndexes(schema as any) }));
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: `${ME}|session` }) } };
    const out = await (getWithDocMany as any)._handler(ctx, { decision_ids: fixture().session_decisions.map((d) => d._id) });
    expect(out).toHaveLength(N);
    expect(reads()).toBe(1);
  });

  // One after another, a person's queue waited on the database once per card and
  // per read: 1.5 s p50 in prod (2027-01-01).
  test("loads its decisions together, in the order asked", async () => {
    const base = makeFakeDb(fixture(), { indexes: schemaIndexes(schema as any) });
    let open = 0, most = 0;
    const db = new Proxy(base, {
      get(target: any, prop) {
        if (prop !== "get") return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
        return async (id: any) => {
          most = Math.max(most, ++open);
          await new Promise((r) => setTimeout(r, 1));
          open--;
          return target.get(id);
        };
      },
    });
    const ids = fixture().session_decisions.map((d) => d._id);
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: `${ME}|session` }) } };
    const out = await (getWithDocMany as any)._handler(ctx, { decision_ids: [...ids.slice(0, 5), "session_decisions_gone", ...ids.slice(5)] });
    expect(out.map((d: any) => d.decision._id)).toEqual(ids);
    expect(most).toBeGreaterThanOrEqual(N);
  });
});
