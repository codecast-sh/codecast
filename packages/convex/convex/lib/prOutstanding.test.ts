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

  test("a reply written in codecast by the owner closes it by user id, and so does an agent's", () => {
    const ask = row({ file_path: "a.ts" });
    const reply = (over: Record<string, any>) => row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, author_github_username: undefined, codecast_origin: true, ...over });
    const owner = { userId: "user_1" };
    expect(outstandingThreads([ask, reply({ author_user_id: "user_1", author_kind: "user" })], { owner })).toEqual([]);
    expect(outstandingThreads([ask, reply({ author_user_id: "user_9", author_kind: "agent" })], { owner })).toEqual([]);
    expect(outstandingThreads([ask, reply({})], { owner })).toEqual([]);
  });

  test("a teammate's words written in codecast are an ask on a line too: a new thread, and a reply to the session's answer", () => {
    const owner = { userId: "user_1" };
    const mate = { author_github_username: undefined, author_name: "Sam Vit", author_user_id: "user_9", author_kind: "user", codecast_origin: true };
    const ask = row({ file_path: "a.ts", content: "this leaks", ...mate });
    expect(outstandingThreads([ask], { owner })).toEqual([expect.objectContaining({ content: "this leaks", author: "Sam Vit", teammate: true })]);
    const answer = row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, codecast_origin: true, author_user_id: "user_1", author_kind: "agent" });
    expect(outstandingThreads([ask, answer], { owner })).toEqual([]);
    const again = row({ file_path: "a.ts", github_in_reply_to_id: ask.github_comment_id, ...mate });
    expect(contents(outstandingThreads([ask, answer, again], { owner }))).toEqual(["this leaks"]);
  });

  test("a codecast reply GitHub has not named yet stays in its parent's thread, whether or not the parent is on GitHub", () => {
    const owner = { userId: "user_1" };
    for (const github_comment_id of [undefined, 777]) {
      const ask = row({ file_path: "a.ts", github_comment_id });
      const reply = row({ file_path: "a.ts", github_comment_id: undefined, parent_id: ask._id, codecast_origin: true, author_user_id: "user_1", author_kind: "agent" });
      expect(outstandingThreads([ask, reply], { owner })).toEqual([]);
    }
  });

  test("a resolved thread is left out", () => {
    expect(outstandingThreads([row({ file_path: "a.ts", resolved: true })], {})).toEqual([]);
  });
});

describe("ordinary comments on the pull request page", () => {
  test("one nobody answered is listed with its link and author", () => {
    const out = outstandingThreads([row({ content: "please add a test", html_url: "https://github.com/c/1" })], { prAuthor: "ashot" });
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

  test("listed by a wake, then the owner or author spoke after it: left out", () => {
    const old = row({ content: "old ask", created_at: 100, shepherd_listed_at: 1000 });
    const answer = row({ author_github_username: "ashot", created_at: 2000 });
    expect(outstandingThreads([old, answer], { prAuthor: "ashot" })).toEqual([]);
  });

  test("an own word from before the wake that listed it did not answer it", () => {
    const old = row({ content: "old ask", created_at: 100, shepherd_listed_at: 3000 });
    const earlier = row({ author_github_username: "ashot", created_at: 2000 });
    expect(contents(outstandingThreads([old, earlier], { prAuthor: "ashot" }))).toEqual(["old ask"]);
  });

  test("never listed: an own word around it, newer than its GitHub time or not, does not drop it", () => {
    // C was stored late: the session posted something unrelated at 500, before any wake listed C.
    const c = row({ content: "C", created_at: 100 });
    const unrelated = row({ author_github_username: "ashot", created_at: 500 });
    expect(contents(outstandingThreads([c, unrelated], { prAuthor: "ashot" }))).toEqual(["C"]);
  });

  test("the retried wake lists C for the first time, so an unrelated word from the run does not drop it at the next wake", () => {
    const listedNow = 1000;
    const unrelatedInRun = row({ author_github_username: "ashot", created_at: 900 });
    const c = row({ content: "C", created_at: 100, shepherd_listed_at: listedNow });
    expect(contents(outstandingThreads([c, unrelatedInRun], { prAuthor: "ashot" }))).toEqual(["C"]);
  });

  test("two comments listed in one wake are both cleared by one answer, the page has no threads", () => {
    const a = row({ content: "A", created_at: 100, shepherd_listed_at: 1000 });
    const b = row({ content: "B", created_at: 200, shepherd_listed_at: 1000 });
    const answer = row({ author_github_username: "ashot", created_at: 2000 });
    expect(outstandingThreads([a, b, answer], { prAuthor: "ashot" })).toEqual([]);
  });

  test("a comment listed in an earlier wake and one listed later are told apart by their own stamps", () => {
    const a = row({ content: "A", created_at: 100, shepherd_listed_at: 1000 });
    const answer = row({ author_github_username: "ashot", created_at: 2000 });
    const b = row({ content: "B", created_at: 1500, shepherd_listed_at: 2500 });
    expect(contents(outstandingThreads([a, answer, b], { prAuthor: "ashot" }))).toEqual(["B"]);
  });

  test("each line carries its row id and whether it was listed before, for the wake to stamp", () => {
    const out = outstandingThreads([row({ _id: "rc_a" }), row({ _id: "rc_b", shepherd_listed_at: 5 })], {});
    expect(out.map((l: any) => [l.id, l.listed])).toEqual([["rc_a", false], ["rc_b", true]]);
  });

  test("a comment after the last own word is outstanding", () => {
    const answer = row({ author_github_username: "ashot", created_at: 100, _creationTime: 100 });
    const later = row({ content: "and another thing", created_at: 200, _creationTime: 200 });
    expect(contents(outstandingThreads([answer, later], { prAuthor: "ashot" }))).toEqual(["and another thing"]);
  });

  test("a reply inside a line thread is not part of the page conversation", () => {
    const ask = row({ file_path: "a.ts", content: "line ask" });
    const reply = row({ github_in_reply_to_id: ask.github_comment_id, file_path: undefined, content: "thread reply" });
    const answer = row({ author_github_username: "ashot", created_at: 1e6, _creationTime: 1e6 });
    expect(contents(outstandingThreads([ask, reply, answer], { prAuthor: "ashot" }))).toEqual(["line ask"]);
  });

  test("lines and ordinary comments come back oldest first", () => {
    const rows = [row({ content: "page", created_at: 300 }), row({ file_path: "a.ts", content: "line", created_at: 100 }), row({ content: "page 2", created_at: 200 })];
    expect(contents(outstandingThreads(rows, {}))).toEqual(["line", "page 2", "page"]);
  });
});
