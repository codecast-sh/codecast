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
});
