import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { isOwnerAuthor, mayWakeShepherd, personWithRoleMayWake } from "./prWakeAuthor";

describe("personWithRoleMayWake", () => {
  test("owner, member and collaborator wake, whatever the case", () => {
    for (const role of ["OWNER", "MEMBER", "COLLABORATOR", "member"]) {
      expect(personWithRoleMayWake({ login: "sam" }, role, "ashot")).toBe(true);
    }
  });

  test("an absent or lesser association is not a role", () => {
    for (const role of [undefined, null, "", "NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN"]) {
      expect(personWithRoleMayWake({ login: "sam" }, role, "ashot")).toBe(false);
    }
  });

  test("a bot never wakes it, by type or by name", () => {
    expect(personWithRoleMayWake({ login: "helper", type: "Bot" }, "MEMBER", "ashot")).toBe(false);
    expect(personWithRoleMayWake({ login: "helper[bot]" }, "MEMBER", "ashot")).toBe(false);
  });

  test("the pull request's author never wakes it, whatever the case", () => {
    expect(personWithRoleMayWake({ login: "Ashot" }, "OWNER", "ashot")).toBe(false);
  });

  test("no login, no wake", () => {
    expect(personWithRoleMayWake(undefined, "OWNER", "ashot")).toBe(false);
    expect(personWithRoleMayWake({}, "OWNER", undefined)).toBe(false);
  });
});

describe("isOwnerAuthor", () => {
  test("matches the login without case, or the GitHub id after a rename", () => {
    expect(isOwnerAuthor({ login: "SamVit" }, { login: "samvit" })).toBe(true);
    expect(isOwnerAuthor({ login: "new-name", id: 42 }, { login: "old-name", githubId: "42" })).toBe(true);
    expect(isOwnerAuthor({ login: "other", id: 43 }, { login: "old-name", githubId: "42" })).toBe(false);
  });

  test("an owner with no GitHub account matches nobody", () => {
    expect(isOwnerAuthor({ login: "sam" }, { login: undefined, githubId: undefined })).toBe(false);
    expect(isOwnerAuthor({ login: "sam" }, null)).toBe(false);
  });
});

describe("mayWakeShepherd", () => {
  const PR: any = { _id: "pr_1", author_github_username: "ashot", shepherd_conversation_id: "conv_1" };
  const world = (extra: Record<string, any[]> = {}) =>
    ({ db: makeFakeDb({
      conversations: [{ _id: "conv_1", user_id: "user_1" }],
      users: [{ _id: "user_1", github_username: "Owner-Login", github_id: "7" }],
      review_comments: [],
      ...extra,
    }) }) as any;

  test("a person with a role wakes it", async () => {
    expect(await mayWakeShepherd(world(), PR, { login: "sam" }, "MEMBER")).toBe(true);
  });

  test("a person with no role does not", async () => {
    expect(await mayWakeShepherd(world(), PR, { login: "sam" }, undefined)).toBe(false);
  });

  test("the session owner's own account does not, by login without case or by id", async () => {
    expect(await mayWakeShepherd(world(), PR, { login: "owner-login" }, "OWNER")).toBe(false);
    expect(await mayWakeShepherd(world(), PR, { login: "renamed", id: 7 }, "OWNER")).toBe(false);
  });

  test("a pull request with no shepherd conversation still applies the role rule", async () => {
    expect(await mayWakeShepherd(world(), { ...PR, shepherd_conversation_id: undefined }, { login: "sam" }, "MEMBER")).toBe(true);
  });
});

describe("an owner with no linked GitHub account, while a run was going", () => {
  const PR: any = { _id: "pr_1", author_github_username: "ashot", shepherd_conversation_id: "conv_1", shepherd_task_id: "task_1", shepherd_last_wake_at: 1000 };
  const world = (task: Record<string, any>, user: Record<string, any> = {}) =>
    ({ db: makeFakeDb({
      conversations: [{ _id: "conv_1", user_id: "user_1" }],
      users: [{ _id: "user_1", ...user }],
      agent_tasks: [{ _id: "task_1", status: "running", ...task }],
    }) }) as any;
  const sam = { login: "sam" };

  test("a comment written while the run is going does not wake", async () => {
    expect(await mayWakeShepherd(world({ status: "running" }), PR, sam, "MEMBER", 1500)).toBe(false);
  });

  test("nor one written during a run that has ended since, though its webhook came after", async () => {
    expect(await mayWakeShepherd(world({ status: "scheduled", last_run_at: 3000 }), PR, sam, "MEMBER", 2000)).toBe(false);
  });

  test("one written before the run started, or after it ended, wakes", async () => {
    expect(await mayWakeShepherd(world({ status: "scheduled", last_run_at: 3000 }), PR, sam, "MEMBER", 500)).toBe(true);
    expect(await mayWakeShepherd(world({ status: "scheduled", last_run_at: 3000 }), PR, sam, "MEMBER", 3500)).toBe(true);
    expect(await mayWakeShepherd(world({ status: "scheduled" }), PR, sam, "MEMBER", 1500)).toBe(true);
  });

  test("an owner with a linked login or id is not held to this, a run going or not", async () => {
    expect(await mayWakeShepherd(world({ status: "running" }, { github_username: "owner" }), PR, sam, "MEMBER", 1500)).toBe(true);
    expect(await mayWakeShepherd(world({ status: "running" }, { github_id: "7" }), PR, sam, "MEMBER", 1500)).toBe(true);
  });

  test("a pull request never woken has no run window", async () => {
    expect(await mayWakeShepherd(world({ status: "running" }), { ...PR, shepherd_last_wake_at: undefined }, sam, "MEMBER", 1500)).toBe(true);
  });
});
