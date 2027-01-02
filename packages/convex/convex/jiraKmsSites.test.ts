// Adding a Jira project runs in a mutation, and a mutation cannot fetch, so it must not open a sealed secret: with the key
// service a stored value is opened by a fetch. The connection keeps its site in the clear for this (issue-sync.md S15).
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { fakeKms, type FakeKms } from "./keyService.testkit";
import { forgetDataKeys } from "./lib/sealed";
import { BASE, EMAIL, TOKEN, fakeJira, sid } from "./lib/issueProviders/jira.testkit";

let kms: FakeKms;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  log = spyOn(console, "error").mockImplementation(() => {});
  const jira = fakeJira((call) => (call.path === "/rest/api/3/myself" ? { body: { accountId: "acc1", displayName: "Ana Lee", emailAddress: EMAIL } } : undefined));
  kms = fakeKms(async (url, init) => await jira.fetch(url, init));
});
afterEach(() => {
  kms.restore();
  log.mockRestore();
});

async function connected() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const user = await ctx.db.insert("users", { name: "Ana", email: EMAIL, active_team_id: team });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" });
    return { team, user };
  });
  const me = t.withIdentity({ subject: `${ids.user}|sess` });
  const res = await me.action(api.tokenConnectors.connectWithToken, { provider: "jira", token: TOKEN, config: { email: EMAIL }, team: String(ids.team), endpoint: { base_url: BASE } } as any);
  expect(res.ok).toBe(true);
  return { t, me, ids };
}

describe("adding a Jira project while secrets are sealed by the key service", () => {
  test("a project of the connection's own site is added with the key service gone, one of another site is refused", async () => {
    const w = await connected();
    // The stored endpoint is a sealed value: only a fetch to the key service opens it.
    const [row] = await w.t.run(async (ctx: any) => await ctx.db.query("app_installations").collect());
    expect(row.endpoint_enc.startsWith("k1.")).toBe(true);
    // From here any fetch throws, as it does in a mutation, and no data key is kept.
    forgetDataKeys();
    globalThis.fetch = (async () => { throw new Error("fetch is not allowed in a mutation"); }) as any;
    const add = (external_id: string) => w.me.mutation("issueSync:addSource" as any, { provider: "jira", kind: "jira_project", external_id, name: "x", team_id: w.ids.team });
    expect((await add(sid("10000"))).existing).toBe(false);
    await expect(add(sid("20000", "other.atlassian.net"))).rejects.toThrow("no jira connection");
    // The site is kept in the clear beside the email, and is no setting the card shows.
    expect((await w.t.run(async (ctx: any) => await ctx.db.query("app_installations").collect()))[0].config).toEqual({ email: EMAIL, site: "acme.atlassian.net" });
  });

  test("a client cannot set the site the connection is for", async () => {
    const w = await connected();
    const res = await w.me.action(api.tokenConnectors.connectWithToken, { provider: "jira", token: TOKEN, config: { email: EMAIL, site: "victim.atlassian.net" }, team: String(w.ids.team), endpoint: { base_url: BASE } } as any);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Unknown setting "site"');
    const [row] = await w.t.run(async (ctx: any) => await ctx.db.query("app_installations").collect());
    expect(row.config.site).toBe("acme.atlassian.net");
  });

  test("a connection stored without the site reaches nothing", async () => {
    const w = await connected();
    await w.t.run(async (ctx: any) => {
      const [row] = await ctx.db.query("app_installations").collect();
      await ctx.db.patch(row._id, { config: { email: EMAIL } });
    });
    await expect(w.me.mutation("issueSync:addSource" as any, { provider: "jira", kind: "jira_project", external_id: sid("10000"), name: "x", team_id: w.ids.team })).rejects.toThrow("no jira connection");
  });
});
