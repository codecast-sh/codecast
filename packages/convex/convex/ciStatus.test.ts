import { afterEach, describe, expect, test } from "bun:test";
import { commitStatusOf, post } from "./ciStatus";

// Our runner's verdict as a GitHub commit status (`codecast/<name>`): what each run reads as, and the post through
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

  test("a description stays within GitHub's 140 characters", () => {
    const jobs = Array.from({ length: 40 }, (_, i) => ({ name: `job-${i}`, conclusion: "failure" }));
    expect(commitStatusOf(row({ conclusion: "failure", jobs })).description.length).toBe(140);
  });
});

describe("post", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  const ctxWith = (stored: any, permissions: Record<string, string> | undefined = { statuses: "write" }) => ({
    runQuery: async (_fn: unknown, args: any) => ("user_id" in args ? { installation_id: 7 } : stored),
    runAction: async () => ({ token: "ghs_test", permissions }),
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
