import { describe, expect, test } from "bun:test";
import { outstandingThreads } from "./prOutstanding";

let n = 0;
const row = (over: Record<string, any> = {}) => ({
  _id: `rc_${++n}`, github_comment_id: n, content: `comment ${n}`, created_at: n * 100, _creationTime: n * 100,
  author_github_username: "samvit", author_association: "MEMBER", resolved: false, ...over,
});
const contents = (lines: any[]) => lines.map((l) => l.content);

describe("line threads", () => {
  test("an unanswered thread is outstanding, shown by the comment that opened it", () => {
    const ask = row({ file_path: "a.ts", line_number: 3, content: "rename this" });
    const out = outstandingThreads([ask, row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, content: "still not right" })], { prAuthor: "ashot" });
    expect(contents(out)).toEqual(["rename this"]);
  });

  test("the PR author's reply closes it, whatever the case of the login", () => {
    const ask = row({ file_path: "a.ts" });
    const reply = row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, author_github_username: "Ashot" });
    expect(outstandingThreads([ask, reply], { prAuthor: "ashot" })).toEqual([]);
  });

  test("the session owner's reply closes it on someone else's pull request, by login without case", () => {
    const ask = row({ file_path: "a.ts" });
    const reply = row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, author_github_username: "OWNER-login" });
    expect(outstandingThreads([ask, reply], { prAuthor: "someone-else", owner: { login: "owner-login" } })).toEqual([]);
    expect(outstandingThreads([ask, reply], { prAuthor: "someone-else", owner: { login: "other" } })).toHaveLength(1);
  });

  test("a reply written in codecast by the owner closes it by user id; a teammate's codecast reply is the author's, as before", () => {
    const ask = row({ file_path: "a.ts" });
    const reply = row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, author_github_username: undefined, author_user_id: "user_1" });
    expect(outstandingThreads([ask, reply], { owner: { userId: "user_1" } })).toEqual([]);
    const viaCodecast = row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, author_github_username: undefined, author_user_id: "user_9", codecast_origin: true });
    expect(outstandingThreads([ask, viaCodecast], { owner: { userId: "user_1" } })).toEqual([]);
  });

  test("a resolved thread is left out", () => {
    expect(outstandingThreads([row({ file_path: "a.ts", resolved: true })], {})).toEqual([]);
  });
});

describe("ordinary comments on the pull request page", () => {
  test("one nobody answered is listed with its link and author", () => {
    const out = outstandingThreads([row({ content: "please add a test", html_url: "https://github.com/c/1" })], { prAuthor: "ashot", lastWakeAt: 1e9 });
    expect(out).toEqual([expect.objectContaining({ author: "samvit", content: "please add a test", url: "https://github.com/c/1" })]);
  });

  test("never listed when the owner or the author wrote it", () => {
    const rows = [row({ author_github_username: "Owner-Login" }), row({ author_github_username: "ASHOT" }), row({ author_github_username: undefined, author_user_id: "user_1", codecast_origin: true })];
    expect(outstandingThreads(rows, { prAuthor: "ashot", owner: { login: "owner-login", userId: "user_1" } })).toEqual([]);
  });

  test("a teammate's comment written in codecast is an ask, not the session's words", () => {
    const rows = [row({ author_github_username: undefined, author_user_id: "user_9", codecast_origin: true, content: "ship it?" })];
    expect(contents(outstandingThreads(rows, { owner: { login: "owner-login", userId: "user_1" } }))).toEqual(["ship it?"]);
  });

  test("answered after, and already stored at the last wake: left out", () => {
    const old = row({ content: "old ask", created_at: 100, _creationTime: 100 });
    const answer = row({ author_github_username: "ashot", created_at: 200, _creationTime: 200 });
    expect(outstandingThreads([old, answer], { prAuthor: "ashot", lastWakeAt: 300 })).toEqual([]);
  });

  test("answered after but not yet seen by a wake (never woken): still listed", () => {
    const old = row({ content: "old ask", created_at: 100 });
    const answer = row({ author_github_username: "ashot", created_at: 200 });
    expect(contents(outstandingThreads([old, answer], { prAuthor: "ashot" }))).toEqual(["old ask"]);
  });

  test("a comment that arrived while the session ran is not hidden when it answers an older one", () => {
    // A is old and seen at the last wake (t=1000). B reaches the server at 1500 while the
    // session runs, though GitHub dated it 900. The session answers A at 2000. The delayed wake builds now.
    const a = row({ content: "A", created_at: 500, _creationTime: 500 });
    const b = row({ content: "B", created_at: 900, _creationTime: 1500 });
    const answer = row({ author_github_username: "ashot", created_at: 2000, _creationTime: 2000 });
    expect(contents(outstandingThreads([a, b, answer], { prAuthor: "ashot", lastWakeAt: 1000 }))).toEqual(["B"]);
  });

  test("a comment after the last own word is outstanding", () => {
    const answer = row({ author_github_username: "ashot", created_at: 100, _creationTime: 100 });
    const later = row({ content: "and another thing", created_at: 200, _creationTime: 200 });
    expect(contents(outstandingThreads([answer, later], { prAuthor: "ashot", lastWakeAt: 1000 }))).toEqual(["and another thing"]);
  });

  test("a reply inside a line thread is not part of the page conversation", () => {
    const ask = row({ file_path: "a.ts", content: "line ask" });
    const reply = row({ github_in_reply_to_id: ask.github_comment_id, file_path: undefined, content: "thread reply" });
    const answer = row({ author_github_username: "ashot", created_at: 1e6, _creationTime: 1e6 });
    expect(contents(outstandingThreads([ask, reply, answer], { prAuthor: "ashot", lastWakeAt: 1e7 }))).toEqual(["line ask"]);
  });

  test("lines and ordinary comments come back oldest first", () => {
    const rows = [row({ content: "page", created_at: 300 }), row({ file_path: "a.ts", content: "line", created_at: 100 }), row({ content: "page 2", created_at: 200 })];
    expect(contents(outstandingThreads(rows, {}))).toEqual(["line", "page 2", "page"]);
  });
});
