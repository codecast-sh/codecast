import { afterEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { commitStatusFrom, commitStatusOf, leaseStatusOf, post, postLease, statusContext } from "./ciStatus";

// Our runner's verdict as a GitHub commit status (`codecast/<name>`, a landing run's `codecast/<name>-landing`): what each run reads as, and the post through
// the App's installation token. Synthetic data only.

const REPO = "acme/app";
const SHA = "ab".repeat(20);
const row = (over: Record<string, unknown> = {}) => ({ name: "union-ci", status: "completed", conclusion: "success", host: "union-line-3", run_kind: "main", jobs: [] as any[], ...over }) as any;

describe("commitStatusOf", () => {
  test("pending while it runs, success and failure once it judged, error when the runner broke", () => {
    expect(commitStatusOf(row({ status: "in_progress", conclusion: undefined }))).toEqual({ state: "pending", description: "union-ci run in progress on union-line-3", context: "codecast/union-ci" });
    expect(commitStatusOf(row({ status: "in_progress", conclusion: undefined, run_kind: "landing" })).description).toBe("union-ci landing run in progress on union-line-3");
    expect(commitStatusOf(row())).toEqual({ state: "success", description: "union-ci passed", context: "codecast/union-ci" });
    expect(commitStatusOf(row({ conclusion: "infra" })).state).toBe("error");
    expect(commitStatusOf(row({ conclusion: "failure", jobs: [{ name: "test", conclusion: "failure" }, { name: "lint", conclusion: "success" }, { name: "e2e", conclusion: "skipped" }] }))).toEqual({ state: "failure", description: "union-ci failed: test", context: "codecast/union-ci" });
  });

  test("a landing run posts under its own context, naming its kind; the main run's context is codecast/<name>", () => {
    expect(commitStatusOf(row({ run_kind: "landing", conclusion: "failure", jobs: [{ name: "test", conclusion: "failure" }] }))).toEqual({ state: "failure", description: "union-ci landing run failed: test", context: "codecast/union-ci-landing" });
    expect(commitStatusOf(row({ run_kind: "landing" }))).toEqual({ state: "success", description: "union-ci landing run passed", context: "codecast/union-ci-landing" });
    // A row stored before run_kind was is a main run.
    expect(commitStatusOf(row({ run_kind: undefined })).context).toBe("codecast/union-ci");
    expect(statusContext("union-ci", "main")).toBe("codecast/union-ci");
  });

  test("a description stays within GitHub's 140 characters", () => {
    const jobs = Array.from({ length: 40 }, (_, i) => ({ name: `job-${i}`, conclusion: "failure" }));
    expect(commitStatusOf(row({ conclusion: "failure", jobs })).description.length).toBe(140);
  });
});

describe("post", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  const ctxWith = (stored: any, permissions: Record<string, string> | undefined = { statuses: "write" }) => ({
    runQuery: async (ref: any, args: any) =>
      getFunctionName(ref) === "ciStatus:leaseOfRun" ? null : getFunctionName(ref) === "githubApp:getCachedToken" ? { token: "ghs_test", expires_at: Date.now() + 3_600_000, permissions } : "user_id" in args ? { installation_id: 7 } : stored,
  }) as any;
  const args = { team_id: "t" as any, user_id: "u" as any, repository: REPO, sha: SHA, name: "union-ci" };

  test("posts the stored run's status on its commit, linking the commit's CI page", async () => {
    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (url: string, init: any) => { sent.push({ url, body: JSON.parse(init.body) }); return new Response("{}", { status: 201 }); }) as any;
    expect(await (post as any)._handler(ctxWith(row()), args)).toEqual({ posted: true, state: "success" });
    expect(sent).toEqual([{ url: `https://api.github.com/repos/${REPO}/statuses/${SHA}`, body: { state: "success", description: "union-ci passed", context: "codecast/union-ci", target_url: `https://codecast.sh/ci/${REPO}/${SHA}` } }]);
  });

  test("an App without statuses: write posts nothing and says why", async () => {
    globalThis.fetch = (async () => { throw new Error("no request expected"); }) as any;
    const r = await (post as any)._handler(ctxWith(row(), { statuses: "read" }), args);
    expect(r.posted).toBe(false);
    expect(r.reason).toContain("statuses: write");
  });
});

describe("leaseStatusOf", () => {
  const lease = (over: Record<string, unknown>) => ({ status: "done", event: "push", ...over }) as any;
  test("pending from the moment a commit is queued, and while a host runs it", () => {
    expect(leaseStatusOf(lease({ status: "queued" }), "union-ci")).toEqual({ state: "pending", description: "union-ci run queued", context: "codecast/union-ci" });
    expect(leaseStatusOf(lease({ status: "running", host: "union-line-3" }), "union-ci")?.description).toBe("union-ci run running on union-line-3");
    expect(leaseStatusOf(lease({ status: "queued", event: "pull_request" }), "union-ci")).toEqual({ state: "pending", description: "union-ci landing run queued", context: "codecast/union-ci-landing" });
    expect(leaseStatusOf(lease({ event: "pull_request", conclusion: "refused" }), "union-ci")).toEqual({ state: "error", description: "union-ci landing run refused to run this commit", context: "codecast/union-ci-landing" });
  });

  test("every ending posts, so a lease always closes the pending it opened", () => {
    expect(leaseStatusOf(lease({ conclusion: `superseded by ${"cd".repeat(20)}` }), "union-ci")).toEqual({ state: "error", description: `superseded by ${"cd".repeat(20)}`, context: "codecast/union-ci" });
    expect(leaseStatusOf(lease({ conclusion: "superseded" }), "union-ci")?.state).toBe("error");
    expect(leaseStatusOf(lease({ conclusion: "infra" }), "union-ci")?.state).toBe("error");
    expect(leaseStatusOf(lease({ conclusion: "not_triggered" }), "union-ci")).toEqual({ state: "success", description: "not triggered: no CI job runs for this change", context: "codecast/union-ci" });
    // Readers act on the state alone: a refusal, an ending codecast does not know, or none, never reads as a pass.
    expect(leaseStatusOf(lease({ conclusion: "refused" }), "union-ci")).toEqual({ state: "error", description: "union-ci refused to run this commit", context: "codecast/union-ci" });
    expect(leaseStatusOf(lease({ conclusion: "some new ending" }), "union-ci")).toEqual({ state: "error", description: "union-ci ended some new ending", context: "codecast/union-ci" });
    expect(leaseStatusOf(lease({ conclusion: undefined }), "union-ci").state).toBe("error");
    expect(leaseStatusOf(lease({ conclusion: "success" }), "union-ci")).toEqual({ state: "success", description: "union-ci passed", context: "codecast/union-ci" });
    expect(leaseStatusOf(lease({ conclusion: "failure" }), "union-ci")?.state).toBe("failure");
    expect(leaseStatusOf(lease({ conclusion: "superseded by " + "x".repeat(200) }), "union-ci").description.length).toBe(140);
  });
});

describe("postLease", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  test("a lease that moved on while its post was in flight is posted again as it now stands", async () => {
    const running = { _id: "l1", repository: REPO, sha: SHA, status: "running", host: "h", event: "push", updated_at: 1 };
    const finished = { ...running, status: "done", conclusion: "not_triggered", updated_at: 2 };
    const reads = [running, finished, finished];
    const ctx = {
      runQuery: async (ref: any) => {
        if (getFunctionName(ref) === "githubApp:getCachedToken") return { token: "ghs_test", expires_at: Date.now() + 3_600_000, permissions: { statuses: "write" } };
        const lease = reads.shift();
        return { lease, leases: [lease], row: null, name: "union-ci", installation_id: 7 };
      },
      runMutation: async () => null,
    } as any;
    const sent: string[] = [];
    globalThis.fetch = (async (_url: string, init: any) => { sent.push(JSON.parse(init.body).state); return new Response("{}", { status: 201 }); }) as any;
    expect(await (postLease as any)._handler(ctx, { lease_id: "l1" })).toEqual({ posted: true, state: "success" });
    expect(sent).toEqual(["pending", "success"]);
  });
});

describe("commitStatusFrom", () => {
  const lease = (over: Record<string, unknown>) => ({ status: "done", event: "push", ...over }) as any;
  test("the worst lane decides: a lane queued or passed never hides another lane's failure", () => {
    expect(commitStatusFrom([lease({ conclusion: "failure" }), lease({ status: "queued" })], null, "union-ci")?.state).toBe("failure");
    expect(commitStatusFrom([lease({ conclusion: "success" }), lease({ status: "running", host: "mac" })], null, "union-ci")?.state).toBe("pending");
    expect(commitStatusFrom([lease({ conclusion: "not_triggered" }), lease({ conclusion: "success" })], null, "union-ci")?.description).toBe("union-ci passed");
    expect(commitStatusFrom([], null, "union-ci")).toBeNull();
  });

  test("a running lease whose own run has recorded its verdict reads as that verdict, another run's does not count", () => {
    const running = lease({ status: "running", run_id: "r1" });
    expect(commitStatusFrom([running], row({ run_id: "castci-r1" }), "union-ci")?.state).toBe("success");
    expect(commitStatusFrom([running], row({ run_id: "castci-r0" }), "union-ci")?.state).toBe("pending");
    expect(commitStatusFrom([running, lease({ status: "running", run_id: "r2" })], row({ run_id: "castci-r1" }), "union-ci")?.state).toBe("pending");
  });

  test("a stored run stands in for a lease when it is the commit's newer word", () => {
    const infra = lease({ conclusion: "infra", run_id: "r1", lane: "linux", claimed_at: 5, updated_at: 10 });
    const state = (leases: any[], over: Record<string, unknown>) => commitStatusFrom(leases, row({ run_id: "castci-byhand", started_at: 15, updated_at: 20, ...over }), "union-ci")?.state;
    const going = { status: "in_progress", conclusion: undefined };
    // A verdict outranks a lease that has none, whichever came first.
    for (const conclusion of ["infra", "refused", "superseded by abc"]) {
      expect(state([lease({ ...infra, conclusion })], {})).toBe("success");
      expect(state([lease({ ...infra, conclusion })], { conclusion: "failure" })).toBe("failure");
      expect(state([lease({ ...infra, conclusion })], { started_at: 1, updated_at: 2 })).toBe("success");
    }
    expect(state([infra], { run_id: "castci-r1" })).toBe("success");
    // Between two verdicts the later run decides.
    const passed = lease({ conclusion: "success", run_id: "r1", claimed_at: 5, updated_at: 10 });
    expect(state([passed], { conclusion: "failure" })).toBe("failure");
    expect(state([passed], { conclusion: "failure", started_at: 1 })).toBe("success");
    // A run that judged nothing says nothing, one still going only when it is newer.
    for (const l of [infra, passed]) expect(state([l], { conclusion: "infra" })).toBe(state([l], { ...going, updated_at: 5 }));
    expect(state([infra], { conclusion: "infra" })).toBe("error");
    expect(state([passed], { conclusion: "infra" })).toBe("success");
    expect(state([infra], going)).toBe("pending");
    // A commit queued after it waits for its run, and so does one the pool is running.
    expect(state([lease({ status: "queued", queued_at: 10 })], {})).toBe("success");
    expect(state([lease({ status: "queued", queued_at: 30 })], {})).toBe("pending");
    expect(state([lease({ status: "running", run_id: "r2", claimed_at: 10 })], {})).toBe("pending");
  });

  test("a run by hand counts as the linux lane's when only darwin has a lease", () => {
    const state = (darwin: string, conclusion: string) => commitStatusFrom([lease({ conclusion: darwin, run_id: "r2", lane: "darwin" })], row({ run_id: "castci-byhand", conclusion }), "union-ci")?.state;
    expect(state("success", "failure")).toBe("failure");
    expect(state("success", "success")).toBe("success");
    expect(state("success", "infra")).toBe("success");
    expect(state("infra", "success")).toBe("error");
  });

  test("a stored run never speaks for another lane", () => {
    const darwin = lease({ conclusion: "infra", run_id: "r2", lane: "darwin", updated_at: 10 });
    const linux = lease({ conclusion: "success", run_id: "r1", lane: "linux", updated_at: 10 });
    for (const run_id of ["castci-r1", "castci-byhand"]) expect(commitStatusFrom([linux, darwin], row({ run_id, updated_at: 20 }), "union-ci")?.state).toBe("error");
  });

  test("a stored failure keeps the failed jobs' names on GitHub", () => {
    const stored = row({ conclusion: "failure", jobs: [{ name: "lint", conclusion: "failure" }, { name: "unit", conclusion: "failure" }] });
    expect(commitStatusFrom([lease({ conclusion: "failure" })], stored, "union-ci")?.description).toBe("union-ci failed: lint, unit");
  });
});
