import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { ECHO_WINDOW_MS, findPageEcho } from "./prPageComments";

const PR: any = { _id: "pr_1" };
const NOW = 10_000_000;
const ctx = (rows: any[]) => ({ db: makeFakeDb({ review_comments: rows }) }) as any;
const mine = { _id: "rc1", pull_request_id: "pr_1", codecast_origin: true, content: "ok to merge\n", created_at: NOW - 1000 };

describe("findPageEcho", () => {
  test("a codecast page comment still waiting for its GitHub id, with the same words, written a moment ago", async () => {
    expect((await findPageEcho(ctx([mine]), PR, "ok to merge", NOW))?._id).toBe("rc1");
  });

  test("not one whose mirror failed long ago", async () => {
    expect(await findPageEcho(ctx([{ ...mine, created_at: NOW - ECHO_WINDOW_MS - 1 }]), PR, "ok to merge", NOW)).toBeNull();
  });

  test("not once the id is recorded, not for other words, a line comment, a held note, another pull request or a blank", async () => {
    for (const row of [{ github_comment_id: 9 }, { file_path: "a.ts" }, { pending_review: true }, { pull_request_id: "pr_2" }]) {
      expect(await findPageEcho(ctx([{ ...mine, ...row }]), PR, "ok to merge", NOW)).toBeNull();
    }
    expect(await findPageEcho(ctx([mine]), PR, "something else", NOW)).toBeNull();
    expect(await findPageEcho(ctx([mine]), PR, "  ", NOW)).toBeNull();
  });

  test("of two identical rows the older one is the echo", async () => {
    const younger = { ...mine, _id: "rc2", created_at: NOW - 500 };
    expect((await findPageEcho(ctx([younger, mine]), PR, "ok to merge", NOW))?._id).toBe("rc1");
  });
});
