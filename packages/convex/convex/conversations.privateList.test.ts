import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { privateConversationsPage } from "./conversations";

const USER = "u".repeat(31) + "a";

function fixture(count: number) {
  const reads = { messages: 0, collects: 0 };
  const db = makeFakeDb({
    users: [{ _id: USER }],
    conversations: Array.from({ length: count }, (_, i) => ({
      _id: `c${i}`, user_id: USER, session_id: `s${i}`, is_private: true, updated_at: i, started_at: i, message_count: 1,
      ...(i % 2 ? { title: `T${i}` } : {}),
    })).concat([{ _id: "open", user_id: USER, session_id: "open", is_private: false, updated_at: 1, started_at: 1, message_count: 1, title: "Open" }]),
    messages: [{ _id: "m0", conversation_id: `c${count - 2}`, role: "user", content: "  Fix the login  ", timestamp: 1 }],
  });
  const query = db.query.bind(db);
  db.query = ((table: string) => {
    if (table === "messages") reads.messages++;
    return query(table as never);
  }) as never;
  return { db, reads };
}

describe("the private list", () => {
  test("comes in pages that together hold every private session once, and no other", async () => {
    const { db } = fixture(250);
    const seen: string[] = [];
    let pages = 0;
    for (let cursor: string | null = null; ; pages++) {
      const page = await privateConversationsPage({ db } as never, USER as never, cursor);
      expect(page.items.length).toBeLessThanOrEqual(100);
      seen.push(...page.items.map((i) => i.session_id));
      cursor = page.cursor;
      if (!cursor) break;
    }
    expect(pages).toBe(2);
    expect(new Set(seen).size).toBe(250);
    expect(seen).toHaveLength(250);
    expect(seen).not.toContain("open");
  });

  test("an older CLI gets the full list or a visible upgrade request", async () => {
    const legacy = (count: number) => privateConversationsPage({ db: fixture(count).db } as never, USER as never, undefined);
    expect((await legacy(250)).items).toHaveLength(250);
    await expect(legacy(1001)).rejects.toThrow("Update cast");
  });

  test("reads messages only for sessions without a title, and few of those", async () => {
    const { db, reads } = fixture(100);
    const page = await privateConversationsPage({ db } as never, USER as never, null);
    expect(reads.messages).toBe(15);
    expect(page.items.find((i) => i.session_id === "s98")?.title).toBe("Fix the login");
    expect(page.items.find((i) => i.session_id === "s99")?.title).toBe("T99");
  });
});
