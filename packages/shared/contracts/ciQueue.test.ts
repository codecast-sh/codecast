import { describe, expect, test } from "bun:test";
import { pullRequestQueue, pushedBranch, pushQueue, queueHeads } from "./ciQueue";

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
    for (const action of ["opened", "synchronize", "reopened"]) expect(pullRequestQueue({ ...pr, action })).toEqual({ commit: { sha: s("e") }, landing: "feature" });
  });
  test("never a fork's head, another base, or an action that brings no new head", () => {
    expect(pullRequestQueue({ ...pr, headRepository: "mallory/app" })).toMatchObject({ skip: expect.stringContaining("fork") });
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
