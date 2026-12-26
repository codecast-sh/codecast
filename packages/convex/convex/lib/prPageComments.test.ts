import { afterEach, describe, expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { ECHO_WINDOW_MS, appBotLogin, findPageEcho, goesOutAsPageComment } from "./prPageComments";

const PR: any = { _id: "pr_1", head_sha: "abc123" };
const NOW = 10_000_000;
const users = [
  { _id: "user_9", github_username: "Teammate", github_id: "99" },
  { _id: "user_8", github_username: "other" },
];
const ctx = (rows: any[], extra: Record<string, any[]> = {}) => ({ db: makeFakeDb({ review_comments: rows, users, ...extra }) }) as any;
const mine = { _id: "rc1", pull_request_id: "pr_1", codecast_origin: true, content: "ok to merge\n", _creationTime: NOW - 1000, author_user_id: "user_9" };
const teammate = { login: "teammate" };
const echo = (rows: any[], user: any = teammate, body = "ok to merge", pr = PR) => findPageEcho(ctx(rows), pr, { body, user }, NOW);
afterEach(() => { delete process.env.GITHUB_APP_SLUG; });

describe("findPageEcho", () => {
  test("a codecast page comment still waiting for its GitHub id, with the same words, written a moment ago by this author", async () => {
    expect((await echo([mine]))?._id).toBe("rc1");
  });

  test("not one whose mirror failed long ago", async () => {
    expect(await echo([{ ...mine, _creationTime: NOW - ECHO_WINDOW_MS - 1 }])).toBeNull();
  });

  test("not once the id is recorded, not for other words, a line comment, a held note, another pull request or a blank", async () => {
    for (const row of [{ github_comment_id: 9 }, { file_path: "a.ts", line_number: 3 }, { pending_review: true }, { pull_request_id: "pr_2" }]) {
      expect(await echo([{ ...mine, ...row }])).toBeNull();
    }
    expect(await echo([mine], teammate, "something else")).toBeNull();
    expect(await echo([mine], teammate, "  ")).toBeNull();
  });

  test("of two identical rows the older one is the echo", async () => {
    const younger = { ...mine, _id: "rc2", _creationTime: NOW - 500 };
    expect((await echo([younger, mine]))?._id).toBe("rc1");
  });

  test("a reviewer's identical words are not the echo: only the row author's linked login, by id or by login without case", async () => {
    expect(await echo([mine], { login: "reviewer" })).toBeNull();
    expect(await echo([mine], { login: "other" })).toBeNull();
    expect((await echo([mine], { login: "TEAMMATE" }))?._id).toBe("rc1");
    expect((await echo([mine], { login: "renamed", id: 99 }))?._id).toBe("rc1");
    expect(await echo([mine], { login: "renamed", id: 98 })).toBeNull();
    // A row whose author is unknown is posted by the App or not at all.
    expect(await echo([{ ...mine, author_user_id: undefined }], teammate)).toBeNull();
    // No author on the payload is no echo.
    expect(await echo([mine], {})).toBeNull();
  });

  test("the App's bot is the echo of whoever wrote the row, and no other bot is", async () => {
    expect((await echo([mine], { login: "codecast-sh[bot]", type: "Bot" }))?._id).toBe("rc1");
    expect((await echo([{ ...mine, author_user_id: undefined }], { login: "Codecast-SH[bot]", type: "Bot" }))?._id).toBe("rc1");
    expect(await echo([mine], { login: "dependabot[bot]", type: "Bot" })).toBeNull();
    process.env.GITHUB_APP_SLUG = "our-app";
    expect(appBotLogin()).toBe("our-app[bot]");
    expect((await echo([mine], { login: "our-app[bot]", type: "Bot" }))?._id).toBe("rc1");
    expect(await echo([mine], { login: "codecast-sh[bot]", type: "Bot" })).toBeNull();
  });

  test("a row with a file but no line, or no head commit, goes out as a page comment and is found as one", async () => {
    const noLine = { ...mine, file_path: "a.ts" };
    expect((await echo([noLine]))?._id).toBe("rc1");
    expect((await echo([{ ...noLine, line_number: 4 }], teammate, "ok to merge", { ...PR, head_sha: undefined }))?._id).toBe("rc1");
    expect(await echo([{ ...noLine, line_number: 4 }])).toBeNull();
  });

  test("a reply to a line comment that reached GitHub is a review reply, not a page comment", async () => {
    const parent = { _id: "rc0", pull_request_id: "pr_1", file_path: "a.ts", line_number: 3, github_comment_id: 55 };
    const reply = { ...mine, parent_id: "rc0" };
    expect(await findPageEcho(ctx([reply, parent]), PR, { body: "ok to merge", user: teammate }, NOW)).toBeNull();
    // Under a parent that is itself a page comment, it is one more page comment.
    const page = { ...parent, file_path: undefined, line_number: undefined };
    expect((await findPageEcho(ctx([reply, page]), PR, { body: "ok to merge", user: teammate }, NOW))?._id).toBe("rc1");
  });

  test("reads only the rows of the window, not every comment on the pull request", async () => {
    const old = Array.from({ length: 50 }, (_, i) => ({ ...mine, _id: `old${i}`, _creationTime: i + 1, content: "history" }));
    const db = makeFakeDb({ review_comments: [...old, mine], users });
    const read: string[] = [];
    const query = db.query.bind(db);
    db.query = ((table: string) => {
      const q: any = query(table);
      const index = q.withIndex.bind(q);
      q.withIndex = (name: string, build: any) => {
        const r: any = index(name, build);
        const collect = r.collect.bind(r);
        r.collect = async () => { const rows = await collect(); read.push(...rows.map((x: any) => x._id)); return rows; };
        return r;
      };
      return q;
    }) as any;
    expect((await findPageEcho({ db } as any, PR, { body: "ok to merge", user: teammate }, NOW))?._id).toBe("rc1");
    expect(read).toEqual(["rc1"]);
  });
});

describe("goesOutAsPageComment", () => {
  test("a comment with no file, or a file without a line or a head commit, goes on the page; a line comment or a review reply does not", () => {
    expect(goesOutAsPageComment({}, "abc", null)).toBe(true);
    expect(goesOutAsPageComment({ file_path: "a.ts" }, "abc", null)).toBe(true);
    expect(goesOutAsPageComment({ file_path: "a.ts", line_number: 2 }, undefined, null)).toBe(true);
    expect(goesOutAsPageComment({ file_path: "a.ts", line_number: 2 }, "abc", null)).toBe(false);
    expect(goesOutAsPageComment({}, "abc", { github_comment_id: 5, file_path: "a.ts" })).toBe(false);
    expect(goesOutAsPageComment({}, "abc", { file_path: "a.ts" })).toBe(true);
  });
});
