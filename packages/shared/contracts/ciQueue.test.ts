import { describe, expect, test } from "bun:test";
import { forkHeadRefusal, pullRequestQueue, pushedBranch, pushQueue, queueHeads } from "./ciQueue";

const s = (c: string) => c.repeat(40);

describe("what a push queues", () => {
  test("each first-parent commit, oldest first, its parent as before", () => {
    expect(pushQueue({ before: s("a"), after: s("c"), chain: [s("b"), s("c")] })).toEqual([{ sha: s("b"), before: s("a") }, { sha: s("c"), before: s("b") }]);
  });
  test("a caller that reads parents uses them; the chain is capped to its newest", () => {
    expect(pushQueue({ before: s("a"), after: s("c"), chain: [s("b"), s("c")], parentOf: () => s("f") })).toEqual([{ sha: s("b"), before: s("f") }, { sha: s("c"), before: s("f") }]);
    expect(pushQueue({ before: s("a"), after: s("d"), chain: [s("b"), s("c"), s("d")], cap: 2 }).map((c) => c.sha)).toEqual([s("c"), s("d")]);
  });
  test("a new branch or a forced push queues the head alone, with no base; a deletion queues nothing", () => {
    expect(pushQueue({ before: "0".repeat(40), after: s("c"), chain: [s("b"), s("c")] })).toEqual([{ sha: s("c") }]);
    expect(pushQueue({ before: null, after: s("c"), chain: [] })).toEqual([{ sha: s("c") }]);
    expect(pushQueue({ before: s("a"), after: s("c"), chain: [s("b"), s("c")], forced: true })).toEqual([{ sha: s("c") }]);
    expect(pushQueue({ before: s("a"), after: "0".repeat(40), chain: [] })).toEqual([]);
  });
  test("an empty chain still queues the head on its before", () => {
    expect(pushQueue({ before: s("a"), after: s("c"), chain: [] })).toEqual([{ sha: s("c"), before: s("a") }]);
  });
  test("branches, not tags", () => {
    expect(pushedBranch("refs/heads/main")).toBe("main");
    expect(pushedBranch("refs/tags/v1")).toBeNull();
  });
});

describe("what a pull request queues", () => {
  const pr = { action: "opened", repository: "acme/app", headRepository: "acme/app", baseRef: "main", headSha: s("e"), headRef: "feature", branch: "main" };
  test("its head when opened, pushed to or reopened, with its branch as the landing", () => {
    for (const action of ["opened", "synchronize", "reopened"]) expect(pullRequestQueue({ ...pr, action })).toEqual({ commit: { sha: s("e") }, landing: "feature", fork: false });
  });
  test("a fork's head, or one whose repository is gone, is marked for the write-access check", () => {
    for (const headRepository of ["mallory/app", null]) expect(pullRequestQueue({ ...pr, headRepository })).toEqual({ commit: { sha: s("e") }, landing: "feature", fork: true });
  });
  test("a fork's head runs only when its author owns the fork and GitHub gives author and sender write access", () => {
    const ok = { action: "synchronize", headOwner: "Lee", author: "lee", authorPermission: "write", senderPermission: "admin" } as const;
    expect(forkHeadRefusal(ok)).toBeNull();
    expect(forkHeadRefusal({ ...ok, action: "opened" })).toBeNull();
    expect(forkHeadRefusal({ ...ok, authorPermission: "read" })).toContain("author has no write access");
    expect(forkHeadRefusal({ ...ok, senderPermission: "none" })).toContain("pushed it has no write access");
    expect(forkHeadRefusal({ ...ok, authorPermission: null })).toContain("did not confirm");
    expect(forkHeadRefusal({ ...ok, senderPermission: null })).toContain("did not confirm");
    for (const headOwner of ["mallory", null]) expect(forkHeadRefusal({ ...ok, headOwner })).toContain("not its author's own");
    expect(forkHeadRefusal({ ...ok, author: null })).toContain("not its author's own");
    // Someone let into the fork may have pushed while it was closed; the reopen's sender did not.
    expect(forkHeadRefusal({ ...ok, action: "reopened" })).toContain("push a commit");
  });
  test("never another base, or an action that brings no new head", () => {
    expect(pullRequestQueue({ ...pr, baseRef: "release" })).toMatchObject({ skip: expect.stringContaining("release") });
    expect(pullRequestQueue({ ...pr, action: "labeled" })).toMatchObject({ skip: expect.stringContaining("labeled") });
  });
});

describe("which queued commits a host runs", () => {
  const q = (sha: string, before?: string, extra: Record<string, string> = {}) => ({ sha, ...(before ? { before } : {}), event: "push", status: "queued", ...extra });
  test("only the newest of consecutive queued main commits, as GitHub runs a push's head", () => {
    expect(queueHeads([q("b", "a"), q("c", "b"), q("d", "c")]).map((l) => l.sha)).toEqual(["d"]);
  });
  test("a running run that widened over queued commits keeps them out until it ends", () => {
    const queued = [q("b", "a"), q("c", "b")];
    // d's run was claimed with c and b queued below it: parent c, before a.
    expect(queueHeads(queued, [{ parent: "c", before: "a", event: "push" }])).toEqual([]);
    // A run that did not widen (no parent) covers nothing below it.
    expect(queueHeads(queued, [{ before: "c", event: "push" }]).map((l) => l.sha)).toEqual(["c"]);
  });
  test("a widened lease queued again after its host was lost still covers the commits it judges", () => {
    // c took over b and a when first claimed (parent b, before x), then went back to the queue.
    const queued = [q("a", "x"), q("b", "a"), { ...q("c", "x"), parent: "b" }];
    expect(queueHeads(queued).map((l) => l.sha)).toEqual(["c"]);
  });
  test("a commit below a running or finished one stays; pull request heads always stay", () => {
    expect(queueHeads([q("b", "a"), q("c", "b", { status: "running" })]).map((l) => l.sha)).toEqual(["b", "c"]);
    expect(queueHeads([q("b", "a"), q("c", "b", { event: "pull_request" })]).map((l) => l.sha)).toEqual(["b", "c"]);
    expect(queueHeads([q("b", "a"), q("x", "y")]).map((l) => l.sha)).toEqual(["b", "x"]);
  });
});
