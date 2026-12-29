import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { ROWS_READ, gatherWakeContext, newestRows } from "./prWakeContext";
import { MAX_COMMENTS, buildWakePrompt } from "./prWakePrompt";

const PR: any = { _id: "pr_1", team_id: "team_1", number: 12, title: "t", repository: "acme/web", state: "open", author_github_username: "ashot" };
const row = (i: number) => ({ _id: `c${i}`, _creationTime: i + 1, pull_request_id: "pr_1", content: `ask ${i}`, created_at: i, author_github_username: "samvit", resolved: false });
const world = (count: number) => {
  const db = makeFakeDb({ review_comments: Array.from({ length: count }, (_, i) => row(i)), reviews: [], tasks: [], conversations: [], users: [] });
  return { db } as any;
};
const promptOf = async (count: number) => {
  const context = await gatherWakeContext(world(count), PR);
  return { context, prompt: buildWakePrompt({ pr: PR, reason: "issue_comment_created", ...context }) };
};

describe("the comments a wake reads", () => {
  test("no more than the limit, the newest, oldest first", async () => {
    const { rows, more } = await newestRows(world(ROWS_READ + 5), "review_comments", "pr_1" as any);
    expect(rows).toHaveLength(ROWS_READ);
    expect(rows[0]._id as string).toBe("c5");
    expect(rows.at(-1)!._id as string).toBe(`c${ROWS_READ + 4}`);
    expect(more).toBe(true);
  });

  test("one comment on a pull request with thousands reads no more than the limit and one row", async () => {
    const { db } = world(ROWS_READ * 3);
    const read: Record<string, number> = {};
    // Every query of the build, with the rows each one hands back counted.
    const counted = (table: string, query: any): any => new Proxy(query, { get: (q, key) => typeof q[key] !== "function" ? q[key] : (...args: any[]) => {
      const out = q[key](...args);
      if (!(out instanceof Promise)) return counted(table, out);
      return out.then((rows: any) => { read[table] = (read[table] ?? 0) + (Array.isArray(rows) ? rows.length : rows ? 1 : 0); return rows; });
    } });
    await gatherWakeContext({ db: { get: db.get.bind(db), query: (table: string) => counted(table, db.query(table)) } }, PR);
    expect(read.review_comments).toBe(ROWS_READ + 1);
  });

  test("exactly the limit leaves nothing unread", async () => {
    expect((await newestRows(world(ROWS_READ), "review_comments", "pr_1" as any)).more).toBe(false);
  });

  test("the prompt says the hidden ones are at least that many when some were not read", async () => {
    const { prompt } = await promptOf(ROWS_READ + 5);
    expect(prompt).toContain(`At least ${ROWS_READ - MAX_COMMENTS} older comments are not shown.`);
    expect(prompt).toContain(`ask ${ROWS_READ + 4}`);
    expect((await promptOf(ROWS_READ)).prompt).toContain(`\n${ROWS_READ - MAX_COMMENTS} older comments are not shown.`);
  });

  test("and says that older ones were not read when all it read are shown", () => {
    const prompt = buildWakePrompt({ pr: PR, reason: "issue_comment_created", comments: [], more_comments: true });
    expect(prompt).toContain("Older comments were not read and are not shown. Read the rest on the pull request: https://github.com/acme/web/pull/12");
  });
});
