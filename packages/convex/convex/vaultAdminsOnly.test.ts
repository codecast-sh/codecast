// A team's Vault opened to its admins only (docs/architecture/vault.md, Admins
// only): what is open narrows, what lands next lands closed, and becoming an
// admin, stopping or leaving is followed through on every secret they reach.
import { expect, setDefaultTimeout, test } from "bun:test";
import { ANA_TOKEN, BEN_TOKEN, api, daemonFeed, read, seed, useVaultTestEnv } from "./secrets.testkit";
import { VAULT_PAGE } from "./lib/secretAccessWrites";

setDefaultTimeout(60_000);
useVaultTestEnv();

const VALUE = "prod-value-doNotLeak-000111";
const ADMINS = { to: { admins: true }, role: "manage", name: "Team admins" };

/** Acme with Ana (made an admin), Ben (a member), and a session of Ben's. */
async function setup() {
  const s = await seed();
  await s.t.run(async (ctx: any) => {
    const seat = (await ctx.db.query("team_memberships").collect()).find((m: any) => m.user_id === s.ana);
    await ctx.db.patch(seat._id, { role: "admin" });
    await ctx.db.insert("conversations", {
      user_id: s.ben, team_id: s.acme, agent_type: "claude_code", session_id: "sess-ben-1", short_id: "jx7ben1", title: "Refunds",
      started_at: Date.now(), updated_at: Date.now(), message_count: 1, is_private: false, status: "active", project_path: "/repo",
    });
  });
  return s;
}
/** Runs what is scheduled for now, each next page included: a job due now starts on a real timer, so a wait for running ones alone returns before it. */
const settle = async (s: any) => {
  const due = () => s.t.run(async (ctx: any) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).some((j: any) => ["pending", "inProgress"].includes(j.state.kind) && j.scheduledTime <= Date.now()));
  while (await due()) {
    await new Promise((r) => setTimeout(r, 1));
    await s.t.finishInProgressScheduledFunctions();
  }
};
const add = (s: any, by: string, name: string, extra: Record<string, unknown> = {}) =>
  s.as(by).action(api.secrets.create, { name, kind: "key", payload: { value: VALUE }, team_id: s.acme, ...extra });
const show = (s: any, by: string, ref: string) => s.as(by).query(api.secrets.show, { ref });
const benRead = (s: any, ref: string) => s.t.action(api.secrets.cliRead, { api_token: BEN_TOKEN, refs: [ref], conversation: "jx7ben1", purpose: "run" });
const switchOn = async (s: any, on = true) => {
  const res = await s.as(s.ana).mutation(api.vaultAccess.setAdminsOnly, { team_id: s.acme, on });
  await settle(s);
  return res;
};
const setRole = async (s: any, user: string, role: "admin" | "member") => {
  await s.as(s.ana).mutation(api.teams.setMemberRole, { member_user_id: user, role, team_id: s.acme });
  await settle(s);
};

test("only an admin signed in to the app turns it on: a member and an api token are refused", async () => {
  const s = await setup();
  expect((await s.as(s.ben).mutation(api.vaultAccess.setAdminsOnly, { team_id: s.acme, on: true })).error).toMatch(/admins/);
  expect((await s.t.mutation(api.vaultAccess.setAdminsOnly, { team_id: s.acme, on: true })).error).toMatch(/admins/);
  expect(await s.as(s.ben).query(api.vaultAccess.adminsOnlyPreview, { team_id: s.acme })).toBeNull();
  expect((await s.t.run((ctx: any) => ctx.db.get(s.acme))).vault_admins_only).toBeUndefined();
});

test("on, every open secret closes to members and stays readable by admins; one already restricted keeps its people", async () => {
  const s = await setup();
  await add(s, s.ben, "bens-key");
  await add(s, s.ana, "prod-db");
  await add(s, s.ana, "shared-with-ben", { access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  await benRead(s, "prod-db");
  expect(await s.as(s.ana).query(api.vaultAccess.adminsOnlyPreview, { team_id: s.acme })).toEqual({ open: 2, restricted: 1, loses: ["Ben"] });

  expect(await switchOn(s)).toEqual({ on: true });
  // His own too: the switch closes what was open, whoever added it.
  for (const name of ["prod-db", "bens-key"]) {
    expect((await benRead(s, name)).error).toMatch(/restricted to Team admins/);
    expect((await show(s, s.ana, name)).access).toEqual({ team: "none", grants: [ADMINS] });
    expect((await read(s.t, [name])).secrets[0].payload.value).toBe(VALUE);
  }
  // He read this one, so it is marked out until it is rotated; the one he never read is not.
  expect((await show(s, s.ana, "prod-db")).exposed).toBe(true);
  expect((await benRead(s, "shared-with-ben")).secrets[0].payload.value).toBe(VALUE);
  const locked = (await s.as(s.ben).query(api.secrets.list, {})).find((r: any) => r.name === "prod-db");
  expect(locked).toMatchObject({ status: "locked", role: "none" });
});

test("a secret that names nobody lands closed: its author keeps manage, an asker keeps use, and a named one is as named", async () => {
  const s = await setup();
  await switchOn(s);
  await add(s, s.ana, "by-admin");
  expect((await show(s, s.ana, "by-admin")).access.grants).toEqual([ADMINS]);
  expect((await benRead(s, "by-admin")).error).toMatch(/restricted/);
  await add(s, s.ben, "by-member");
  expect((await show(s, s.ben, "by-member")).role).toBe("manage");
  expect((await show(s, s.ana, "by-member")).role).toBe("manage");

  await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "asked", why: "deploy", team_id: s.acme });
  await s.as(s.ana).action(api.secrets.fulfill, { ref: "asked", payload: { value: VALUE } });
  expect((await show(s, s.ben, "asked")).role).toBe("use");
  await s.t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "asked-by-admin", why: "deploy", team_id: s.acme });
  await s.as(s.ana).action(api.secrets.fulfill, { ref: "asked-by-admin", payload: { value: VALUE } });
  expect((await benRead(s, "asked-by-admin")).error).toMatch(/restricted/);
  // A personal secret is not the team's to close.
  await s.as(s.ben).action(api.secrets.create, { name: "mine", kind: "key", payload: { value: VALUE }, personal: true });
  expect((await show(s, s.ben, "mine")).access).toBeUndefined();
});

test("off opens nothing: closed secrets stay closed and the next one lands open", async () => {
  const s = await setup();
  await add(s, s.ana, "prod-db");
  await switchOn(s);
  await switchOn(s, false);
  expect((await benRead(s, "prod-db")).error).toMatch(/restricted/);
  await add(s, s.ana, "later");
  expect((await benRead(s, "later")).secrets[0].payload.value).toBe(VALUE);
});

test("an admin made or unmade gains and loses at once, and a value they read is marked out when they stop", async () => {
  const s = await setup();
  await add(s, s.ana, "prod-db");
  await switchOn(s);
  await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "prod-db", why: "backfill", conversation: "jx7ben1" });
  const asks = () => s.t.run((ctx: any) => ctx.db.query("secret_access_asks").collect());
  expect(await asks()).toHaveLength(1);
  await setRole(s, s.ben, "admin");
  // Becoming an admin answers the ask he had open.
  expect(await asks()).toHaveLength(0);
  expect((await benRead(s, "prod-db")).secrets[0].payload.value).toBe(VALUE);
  expect((await show(s, s.ana, "prod-db")).exposed).toBeUndefined();
  await setRole(s, s.ben, "member");
  expect((await benRead(s, "prod-db")).error).toMatch(/restricted/);
  expect((await show(s, s.ana, "prod-db")).exposed).toBe(true);
});

test("removing someone settles every secret, past one page: an admin who read one leaves it marked out, and asks go", async () => {
  const s = await setup();
  await s.t.run(async (ctx: any) => {
    for (let i = 0; i < VAULT_PAGE + 5; i++) {
      await ctx.db.insert("secrets", { workspace: `team:${s.acme}`, team_id: s.acme, short_id: `sec-9${i}`, name: `filler-${i}`, kind: "key", status: "requested", created_by: s.ana, created_at: 1, updated_by: s.ana, updated_at: 1 });
    }
  });
  await add(s, s.ana, "last");
  await switchOn(s);
  const open = await s.t.run(async (ctx: any) => (await ctx.db.query("secrets").collect()).filter((r: any) => !r.access).length);
  expect(open).toBe(0);
  await setRole(s, s.ben, "admin");
  await benRead(s, "last");
  await s.as(s.ana).mutation(api.teams.removeMember, { member_user_id: s.ben, team_id: s.acme });
  await settle(s);
  expect((await show(s, s.ana, "last")).exposed).toBe(true);
  expect((await benRead(s, "last")).error).toBeTruthy();
  // What he read stays in his redaction list, so it never reaches a transcript of his.
  await add(s, s.ana, "after-he-left", { payload: { value: "value-he-never-had-222" } });
  expect(JSON.stringify(await daemonFeed(s.t, BEN_TOKEN))).not.toContain("value-he-never-had-222");
});

test("the admins are a grant like any other: added and taken off one secret, and never the last manager by accident", async () => {
  const s = await setup();
  await add(s, s.ben, "k", { access: { team: "none", grants: [{ to: { admins: true }, role: "use" }] } });
  expect((await show(s, s.ana, "k")).role).toBe("use");
  expect((await show(s, s.ben, "k")).role).toBe("manage");
  const bad = await s.as(s.ben).mutation(api.vaultAccess.setAccess, { ref: "k", access: { team: "none", grants: [{ to: { admins: true, user: String(s.ana) }, role: "use" }] } });
  expect(bad.error).toMatch(/one group, one person or the admins/);
  // Ben steps down with the admins managing it.
  expect(await s.as(s.ben).mutation(api.vaultAccess.setAccess, { ref: "k", access: { team: "none", grants: [{ to: { admins: true }, role: "manage" }, { to: { user: String(s.ben) }, role: "use" }] } })).toMatchObject({ changed: true });
  expect((await show(s, s.ben, "k")).role).toBe("use");
});
