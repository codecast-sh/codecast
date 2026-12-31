// A Shipping card's one word (lib/deploys/cardNow), and what a link into /deploys means for a change with a record
// (lib/deploys/shippingChanges recordMatches).
import { describe, expect, test } from "bun:test";
import { changeLifecycle, type ChangeFacts, type ChangeRunState } from "@codecast/shared/changeLifecycle";
import { lifecycleSpeaks, pullNext } from "../cardNow";
import { focusOf, prMatches, runMatches } from "../focus";
import { recordMatches } from "../shippingChanges";

const byRun = (state: ChangeRunState, live = true) => changeLifecycle({ vehicle: { kind: "branch", name: "b" }, run: { state, stage: "check", live } });
const pr = (over: Partial<ChangeFacts>) => changeLifecycle({ vehicle: { kind: "pr", number: 7 }, ...over });

test("the lifecycle speaks where the column agrees whose turn it is, and never for what only the column can see", () => {
  expect(lifecycleSpeaks({ kind: "moving" }, byRun("checking"))).toBe(true);
  expect(lifecycleSpeaks({ kind: "failed" }, byRun("stopped", false))).toBe(true);
  expect(lifecycleSpeaks({ kind: "line" }, byRun("in_line"))).toBe(true);
  expect(lifecycleSpeaks({ kind: "held" }, byRun("cancelled", false))).toBe(true);
  // On hold behind a blocker, where the run alone reads as a failure.
  expect(lifecycleSpeaks({ kind: "held" }, byRun("stopped", false))).toBe(false);
  for (const kind of ["stalled", "limit", "unknown", "reading"] as const) expect(lifecycleSpeaks({ kind }, byRun("checking"))).toBe(false);
});

describe("what comes next on an open pull request follows its now", () => {
  const next = (over: Partial<ChangeFacts>, draft = false) => pullNext(pr({ ...over, draft }), { draft, author_github_username: "some-login" })?.next ?? null;
  test("each now has its own next step", () => {
    expect(next({ check: { ci: "failure", review: "none" } })).toBe("Its author fixes it and pushes again");
    expect(next({ check: { ci: "success", review: "none" }, land: { state: "conflict" } })).toBe("Its author fixes it and pushes again");
    expect(next({ check: { ci: "pending", review: "none" } })).toBe("Needs a review and a merge after CI");
    expect(next({ check: { ci: "success", review: "required" } })).toBe("Someone reviews it");
    expect(next({ check: { ci: "success", review: "approved" } })).toBe("Someone merges it");
    expect(next({ check: { ci: "success", review: "approved" }, auto_merge: true })).toBe("GitHub merges it by itself");
    expect(next({ check: { ci: "success", review: "none" } }, true)).toBe("Goes on once its author marks it ready");
  });
  test("a now that names no next step leaves the column's own", () => {
    expect(next({ unread: { check: "loading" } })).toBeNull();
  });
});

describe("the change a link names", () => {
  const at = (q: string) => focusOf(new URLSearchParams(q));
  const record = { repository: "acme/app", pr_number: 7, branch: "b", task_id: "t9" };
  test("a pull request's number is its repository's own", () => {
    expect(recordMatches(record, at("pr=7&repo=Acme/App"))).toBe(true);
    expect(recordMatches(record, at("pr=7&repo=acme/site"))).toBe(false);
    expect(recordMatches(record, at("pr=7"))).toBe(true);
    expect(prMatches({ number: 7, head_ref: null, repository: "acme/site" } as any, at("pr=7&repo=acme/app"))).toBe(false);
    expect(runMatches({ pr: { number: 7, repository: "acme/site" } } as any, at("pr=7&repo=acme/app"))).toBe(false);
  });
  test("a task is named by its short id, a change holds its id", () => {
    expect(recordMatches(record, at("task=ct-9"), "t9")).toBe(true);
    expect(recordMatches(record, at("task=ct-9"), null)).toBe(false);
    expect(recordMatches({ ...record, task_id: undefined }, at("task=ct-9"), null)).toBe(false);
  });
});
