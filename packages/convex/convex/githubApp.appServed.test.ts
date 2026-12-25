// A pull request the App could not serve carries github_app_access, and its page shows the install prompt. An
// installation sync (the backfill, which reads GitHub with the installation's token) says the App serves it
// (ingestPull's app_served) and clears the note. A write that did not read through the installation leaves it.
import { afterEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { backfillInstallationPulls, getInstallation, getInstallationForRepoInTeam, stampInstallationSync } from "./githubApp";
import { listPulls } from "./githubApi";
import { syncPRFromGitHub } from "./pull_requests";
import { makeFakeDb } from "./testDb";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const REPO = "codecast-sh/codecast";
const call = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);

function setup(access: "none" | "failing" | undefined) {
  const db = makeFakeDb({
    github_app_installations: [{
      _id: "install", installation_id: 42, team_id: "team", account_login: "codecast-sh",
      repository_selection: "selected", repositories: [{ id: 2, name: "codecast", full_name: REPO }], updated_at: 1,
    }],
    pull_requests: [{
      _id: "pr_1", team_id: "team", github_pr_id: 123, repository: REPO, number: 7, state: "closed",
      author_github_username: "ada", created_at: 1, updated_at: 1, ...(access ? { github_app_access: access } : {}),
    }],
  });
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    if (url.pathname === "/installation/repositories") return Response.json({ repositories: [{ id: 2, name: "codecast", full_name: REPO }] });
    if (url.pathname !== `/repos/${REPO}/pulls`) throw new Error(`Unexpected request: ${url}`);
    return Response.json(url.searchParams.get("state") === "closed" ? [{
      id: 123, number: 7, title: "Existing PR", body: "", state: "closed",
      user: { login: "ada" }, created_at: "2026-09-01T00:00:00Z", updated_at: "2026-09-02T00:00:00Z",
    }] : []);
  }) as typeof fetch;
  const handlers: Record<string, any> = {
    "githubApp:getInstallation": getInstallation,
    "githubApp:getInstallationForRepoInTeam": getInstallationForRepoInTeam,
    "githubApp:stampInstallationSync": stampInstallationSync,
    "githubApi:listPulls": listPulls,
    "pull_requests:syncPRFromGitHub": syncPRFromGitHub,
  };
  const invoke = async (ref: any, args: any): Promise<any> => {
    const name = getFunctionName(ref);
    if (name === "githubApp:getCachedToken") return { token: "test", expires_at: Date.now() + 3_600_000 };
    if (!handlers[name]) throw new Error(`Unexpected function: ${name}`);
    return structuredClone(await call(handlers[name], ctx, args));
  };
  const ctx = { db, runQuery: invoke, runAction: invoke, runMutation: invoke };
  return { ctx, db, row: () => db._tables.pull_requests[0] };
}

describe("an installation sync of a pull request the App could not serve", () => {
  for (const access of ["none", "failing"] as const) {
    test(`clears the ${access} note, since the installation just read it`, async () => {
      const f = setup(access);
      expect(await call(backfillInstallationPulls, f.ctx, { installation_id: 42 })).toEqual({ repositories: 1, pulls: 1 });
      expect(f.row().github_app_access).toBeUndefined();
      expect(f.row().number).toBe(7);
    });
  }

  test("leaves a row that carries no note without one", async () => {
    const f = setup(undefined);
    await call(backfillInstallationPulls, f.ctx, { installation_id: 42 });
    expect(f.row().github_app_access).toBeUndefined();
  });
});

describe("a sync that did not read through the installation", () => {
  const sync = (f: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) => call(syncPRFromGitHub, f.ctx, {
    team_id: "team", github_pr_id: 123, repository: REPO, number: 7, title: "t", body: "", state: "closed",
    author_github_username: "ada", created_at: 1, updated_at: 5, ...extra,
  });

  test("leaves the note, so the page keeps asking for the install", async () => {
    const f = setup("none");
    await sync(f);
    expect(f.row().github_app_access).toBe("none");
    await sync(f, { app_served: false });
    expect(f.row().github_app_access).toBe("none");
  });

  test("a sync that says the App served clears it", async () => {
    const f = setup("failing");
    await sync(f, { app_served: true });
    expect(f.row().github_app_access).toBeUndefined();
  });
});
