// A fork's pull request head on the CI pool: GitHub's signed delivery, the write-access answers, and what is queued or
// posted, over the real functions with GitHub stood in for. Synthetic data only.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { dropScheduled } from "./scheduled.testkit";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const HEAD = "ab".repeat(20);
const realFetch = globalThis.fetch;
const opened: any[] = [];
afterEach(async () => {
  for (const t of opened.splice(0)) await dropScheduled(t);
  globalThis.fetch = realFetch;
});

type Answer = string | number;

/** A pool on acme/app, and GitHub answering each login's permission (a number is an HTTP error; absent is a 404). */
async function world(people: Record<string, Answer>) {
  const t = convexTest(schema, allModules);
  opened.push(t);
  const host = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team, repository_selection: "all" } as any);
    await ctx.db.insert("github_installation_tokens", { installation_id: 1, token: "ghs_test", expires_at: Date.now() + 3_600_000, permissions: { statuses: "write" } } as any);
    return user;
  });
  const as = t.withIdentity({ subject: `${host}|session` });
  await as.mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "ci-1", name: "app-ci" });
  const posted: Array<{ sha: string; state: string; context: string; description: string }> = [];
  const asked: string[] = [];
  globalThis.fetch = (async (url: string, init: any) => {
    const who = /\/collaborators\/([^/]+)\/permission$/.exec(String(url))?.[1];
    if (who) {
      asked.push(who);
      const a = people[who];
      if (a === undefined) return new Response("{}", { status: 404 });
      return typeof a === "number" ? new Response("broken", { status: a }) : Response.json({ permission: a, user: { login: who } });
    }
    const sha = /\/statuses\/([0-9a-f]{40})$/.exec(String(url))?.[1];
    if (!sha) throw new Error(`unexpected ${url}`);
    posted.push({ sha, ...JSON.parse(init.body) });
    return new Response("{}", { status: 201 });
  }) as any;
  let n = 0;
  const deliver = async (o: { action?: string; sha?: string; author?: string; owner?: string; sender?: string } = {}) => {
    const author = o.author ?? "lee";
    const owner = o.owner ?? author;
    const event = {
      delivery_id: `d-${++n}`, event_type: "pull_request", action: o.action ?? "opened",
      payload: JSON.stringify({
        repository: { full_name: REPO, default_branch: "main" }, sender: { login: o.sender ?? author },
        pull_request: { number: 7, user: { login: author }, base: { ref: "main" }, head: { sha: o.sha ?? HEAD, ref: "fix", repo: { full_name: `${owner}/app`, owner: { login: owner } } } },
      }),
    };
    // Only the gate itself is run, once and by hand: what the delivery schedules (the gate, and consumers these tests do not
    // concern) is canceled in the delivery's own transaction, or the scheduled gate can answer first.
    const gate = await t.run(async (ctx: any) => {
      await ctx.runMutation(internal.githubWebhooks.storeWebhookEvent, event);
      const jobs = (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.state.kind === "pending");
      for (const f of jobs) await ctx.scheduler.cancel(f._id);
      return jobs.filter((f: any) => f.name.includes("ciForkGate")).at(-1);
    });
    return t.action(internal.ciForkGate.decide, gate!.args[0] as any);
  };
  const leases = () => t.run(async (ctx) => (await ctx.db.query("ci_leases").collect()).map((r) => ({ sha: r.sha, event: r.event, landing: r.landing, fork_pr: r.fork_pr, status: r.status })));
  return { t, as, deliver, leases, posted, asked };
}

describe("a fork's pull request head", () => {
  test("from people with write access is queued at the delivered sha, naming its pull request to the host", async () => {
    const w = await world({ lee: "write", kim: "admin" });
    expect(await w.deliver({ sender: "kim", action: "synchronize" })).toEqual({ queued: 1 });
    expect(w.asked.sort()).toEqual(["kim", "lee"]);
    expect(await w.leases()).toEqual([{ sha: HEAD, event: "pull_request", landing: "fix", fork_pr: 7, status: "queued" }]);
    const claim = await w.as.mutation(api.ciLeases.claim, { repository: REPO, sha: HEAD, lane: "linux", event: "pull_request", host: "ci-1", run_id: "r1" });
    expect(claim).toMatchObject({ claimed: true, lease: { landing: "fix", fork_pr: 7 } });
  });

  const refused: Array<[string, Record<string, Answer>, Parameters<Awaited<ReturnType<typeof world>>["deliver"]>[0], string]> = [
    ["an author with read access", { mal: "read" }, { author: "mal" }, "author has no write access"],
    ["a sender with read access", { lee: "write", mal: "read" }, { sender: "mal" }, "pushed it has no write access"],
    ["a fork a third person owns", { lee: "write" }, { owner: "mal" }, "not its author's own"],
    ["an error about the author", { lee: 500, kim: "write" }, { sender: "kim" }, "did not confirm"],
    ["an error about the sender", { lee: "write", kim: 403 }, { sender: "kim" }, "did not confirm"],
    ["a sender GitHub does not know", { lee: "write" }, { sender: "ghost" }, "did not confirm"],
    ["an answer that is not a permission", { lee: "owner-ish" }, {}, "did not confirm"],
    ["a reopened pull request", { lee: "write" }, { action: "reopened" }, "push a commit"],
  ];
  for (const [what, people, delivery, why] of refused) {
    test(`${what} is refused, with a line on the pull request`, async () => {
      const w = await world(people);
      expect(await w.deliver(delivery)).toMatchObject({ queued: 0, refused: expect.stringContaining(why) });
      expect(await w.leases()).toEqual([]);
      expect(w.posted).toHaveLength(1);
      const { description } = w.posted[0]!; // read first: bun's toMatchObject leaves its matcher in the object
      expect(w.posted[0]).toMatchObject({ sha: HEAD, state: "error", context: "codecast/app-ci-landing", description: expect.stringContaining("A maintainer has to bring this branch in") });
      expect(description.length).toBeLessThanOrEqual(140);
      expect(description).not.toEndWith("…");
    });
  }

  test("a reopen of a head the pool already took keeps that run's status", async () => {
    const w = await world({ lee: "write" });
    await w.deliver();
    expect(await w.deliver({ action: "reopened" })).toMatchObject({ queued: 0 });
    expect(await w.leases()).toHaveLength(1);
    expect(w.posted).toEqual([]);
  });

  test("a member cannot mark a run as a cleared fork's", async () => {
    const w = await world({});
    await expect(w.as.mutation(api.ciLeases.request, { repository: REPO, sha: HEAD, landing: "fix", fork_pr: 7 } as any)).rejects.toThrow();
  });
});
