// A team's Vault opened to its admins only (docs/architecture/vault.md, Admins
// only): what is open narrows, what lands next lands closed, and becoming an
// admin, stopping or leaving is followed through on every secret they reach.
import { expect, setDefaultTimeout, test } from "bun:test";
import { ANA_TOKEN, BEN_TOKEN, api, daemonFeed, read, seed, settle, useVaultTestEnv } from "./secrets.testkit";
import { accessForWrite } from "./lib/secretAccess";
import { VAULT_PAGE, narrowToAdminsPage, settleLeft, settleLost, vaultLeave, type LeftSecret, type LostAt } from "./lib/secretAccessWrites";
import { adminsOnlyAccess } from "@codecast/shared/contracts/secretAccess";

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

test("only an admin turns it on: a member and a caller with neither a session nor a token are refused", async () => {
  const s = await setup();
  expect((await s.as(s.ben).mutation(api.vaultAccess.setAdminsOnly, { team_id: s.acme, on: true })).error).toMatch(/admins/);
  expect((await s.t.mutation(api.vaultAccess.setAdminsOnly, { team_id: s.acme, on: true })).error).toMatch(/admins/);
  expect(await s.as(s.ben).query(api.vaultAccess.adminsOnlyPreview, { team_id: s.acme })).toBeNull();
  expect((await s.t.run((ctx: any) => ctx.db.get(s.acme))).vault_admins_only).toBeUndefined();
});

test("an admin's api token previews it and turns it on, never off; a member's token does neither", async () => {
  const s = await setup();
  await add(s, s.ben, "bens-key");
  const preview = (api_token: string) => s.t.query(api.vaultAccess.adminsOnlyPreview, { api_token, team_id: s.acme });
  const set = async (api_token: string, on: boolean) => {
    const res = await s.t.mutation(api.vaultAccess.setAdminsOnly, { api_token, team_id: s.acme, on });
    await settle(s);
    return res;
  };
  const isOn = async () => !!(await s.t.run((ctx: any) => ctx.db.get(s.acme))).vault_admins_only;
  expect(await preview(BEN_TOKEN)).toBeNull();
  expect((await set(BEN_TOKEN, true)).error).toMatch(/admins/);
  expect(await isOn()).toBe(false);
  expect(await preview(ANA_TOKEN)).toMatchObject({ on: false, open: 1, loses: ["Ben"] });
  expect(await set(ANA_TOKEN, true)).toEqual({ on: true });
  expect((await benRead(s, "bens-key")).error).toMatch(/restricted to Team admins/);
  expect((await set(ANA_TOKEN, false)).error).toMatch(/Only a person turns Admins only off/);
  expect((await set(BEN_TOKEN, false)).error).toMatch(/Only a person/);
  expect(await isOn()).toBe(true);
});

test("an admin's api token restricts an open secret and nothing else, and the switch then leaves it alone", async () => {
  const s = await setup();
  await add(s, s.ben, "bens-key");
  await add(s, s.ana, "prod-db");
  const restrict = (api_token: string, ref: string, access: any) => s.t.mutation(api.vaultAccess.setAccess, { api_token, ref, access });
  const admins = { to: { admins: true }, role: "manage" };
  const keepBen = { team: "none", grants: [admins, { to: { user: String(s.ben) }, role: "manage" }] };
  const open = async (ref: string) => (await show(s, s.ana, ref)).access === undefined;

  // He manages it while it is open, but a member's token closes nothing.
  expect((await restrict(BEN_TOKEN, "bens-key", keepBen)).error).toMatch(/only by the team's admins/);
  // It has to close to the team and leave the admins managing it.
  for (const access of [{ team: "use", grants: [admins] }, { team: "manage", grants: [admins] }, { team: "none", grants: [{ to: { user: String(s.ana) }, role: "manage" }] }, { team: "none", grants: [{ to: { admins: true }, role: "use" }] }]) {
    expect((await restrict(ANA_TOKEN, "bens-key", access)).error).toMatch(/keeps the admins on Can manage/);
  }
  expect(await open("bens-key")).toBe(true);

  expect(await restrict(ANA_TOKEN, "bens-key", keepBen)).toMatchObject({ changed: true });
  expect((await show(s, s.ben, "bens-key")).role).toBe("manage");
  // Restricted now, so a token changes it no more, wider or narrower.
  for (const access of [keepBen, { team: "none", grants: [admins] }]) {
    expect((await restrict(ANA_TOKEN, "bens-key", access)).error).toMatch(/already restricted/);
  }

  await switchOn(s);
  expect((await benRead(s, "bens-key")).secrets[0].payload.value).toBe(VALUE);
  expect((await benRead(s, "prod-db")).error).toMatch(/restricted to Team admins/);
});

test("on, every open secret closes to members and stays readable by admins; one already restricted keeps its people", async () => {
  const s = await setup();
  await add(s, s.ben, "bens-key");
  await add(s, s.ana, "prod-db");
  await add(s, s.ana, "shared-with-ben", { access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  await benRead(s, "prod-db");
  expect(await s.as(s.ana).query(api.vaultAccess.adminsOnlyPreview, { team_id: s.acme })).toEqual({ on: false, closing: null, shared: [], open: 2, asked: 0, restricted: 1, everyone: 0, loses: ["Ben"], stored: true });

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

test("the preview names only who loses use of something that closes, and says when a value was there to copy", async () => {
  const s = await setup();
  const preview = () => s.as(s.ana).query(api.vaultAccess.adminsOnlyPreview, { team_id: s.acme });
  expect(await preview()).toEqual({ on: false, closing: null, shared: [], open: 0, asked: 0, restricted: 0, everyone: 0, loses: [], stored: false });
  await add(s, s.ana, "shared-with-ben", { access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  expect(await preview()).toEqual({ on: false, closing: null, shared: [], open: 0, asked: 0, restricted: 1, everyone: 0, loses: [], stored: false });
  // A request he made closes and keeps him.
  await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "asked", why: "deploy", team_id: s.acme });
  expect(await preview()).toEqual({ on: false, closing: null, shared: [], open: 1, asked: 1, restricted: 1, everyone: 0, loses: [], stored: false });
  await add(s, s.ana, "prod-db");
  expect(await preview()).toEqual({ on: false, closing: null, shared: [], open: 2, asked: 1, restricted: 1, everyone: 0, loses: ["Ben"], stored: true });
  // One an admin asked for keeps nobody besides the admins, so it is not counted apart.
  await s.t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "asked-by-ana", why: "deploy", team_id: s.acme });
  expect(await preview()).toMatchObject({ open: 3, asked: 1 });
  // Everyone can use is a restriction the switch leaves alone, so the preview counts it apart.
  await add(s, s.ana, "team-can-use", { access: { team: "use", grants: [{ to: { user: String(s.ana) }, role: "manage" }] } });
  expect(await preview()).toMatchObject({ open: 3, asked: 1, restricted: 1, everyone: 1 });
  await switchOn(s);
  expect((await benRead(s, "team-can-use")).secrets[0].payload.value).toBe(VALUE);
  // Closed, the ones the whole team still uses are named.
  expect((await preview()).shared).toEqual([{ short_id: (await show(s, s.ana, "team-can-use")).short_id, name: "team-can-use" }]);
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

/** The switch on, and none of its pages run yet. */
const flagOnly = (s: any, on: boolean) => s.t.run((ctx: any) => ctx.db.patch(s.acme, { vault_admins_only: on }));

test("a request the switch has not reached yet is filled for the admins, its asker keeping use", async () => {
  const s = await setup();
  await s.t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "asked-by-admin", why: "deploy", team_id: s.acme });
  await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "asked-by-member", why: "deploy", team_id: s.acme });
  await flagOnly(s, true);
  for (const ref of ["asked-by-admin", "asked-by-member"]) await s.as(s.ana).action(api.secrets.fulfill, { ref, payload: { value: VALUE } });
  expect((await benRead(s, "asked-by-admin")).error).toMatch(/restricted to Team admins/);
  expect((await show(s, s.ben, "asked-by-member")).role).toBe("use");
});

test("a sign-in confirmed for the admins stays theirs when the switch goes off before the laptop saves it", async () => {
  const s = await setup();
  await s.t.run((ctx: any) => ctx.db.insert("devices", { user_id: s.ana, device_id: "lap1", label: "Ana's laptop", platform: "darwin", last_seen: Date.now() } as any));
  await flagOnly(s, true);
  const asked = await s.as(s.ana).mutation(api.secrets.requestSigninCapture, { site: "bank.test", name: "bank", team_id: s.acme, device_id: "lap1", access: adminsOnlyAccess() });
  expect(asked.command_id).toBeTruthy();
  await flagOnly(s, false);
  const cookie = { name: "sid", value: "session-value-000", domain: ".bank.test", path: "/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1000) + 86400 };
  // The laptop's own token, from a daemon that forwards no access.
  await s.t.action(api.secrets.create, { api_token: ANA_TOKEN, name: "bank", kind: "signin", payload: { cookies: [cookie], captured_from: "chrome" }, sites: ["bank.test"], team_id: s.acme });
  expect((await show(s, s.ana, "bank")).access).toEqual({ team: "none", grants: [ADMINS] });
  expect((await benRead(s, "bank")).error).toMatch(/restricted to Team admins/);
});

test("a requested sign-in confirmed for the admins stays theirs and the asker's when the switch goes off before the laptop fills it", async () => {
  const s = await setup();
  await s.t.run((ctx: any) => ctx.db.insert("devices", { user_id: s.ana, device_id: "lap1", label: "Ana's laptop", platform: "darwin", last_seen: Date.now() } as any));
  await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "bank", kind: "signin", sites: ["bank.test"], why: "statements", team_id: s.acme });
  await flagOnly(s, true);
  expect((await s.as(s.ana).mutation(api.secrets.requestSigninCapture, { site: "bank.test", name: "bank", team_id: s.acme, device_id: "lap1", access: adminsOnlyAccess() })).command_id).toBeTruthy();
  await flagOnly(s, false);
  const cookie = { name: "sid", value: "session-value-000", domain: ".bank.test", path: "/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1000) + 86400 };
  await s.t.action(api.secrets.fulfill, { api_token: ANA_TOKEN, ref: "bank", payload: { cookies: [cookie], captured_from: "chrome" } });
  const { status, access } = await show(s, s.ana, "bank");
  expect(status).toBe("ready");
  expect(access).toMatchObject({ team: "none", grants: [{ to: { admins: true }, role: "manage" }, { to: { user: String(s.ben) }, role: "use" }] });
});

/** Runs `fn` with the jobs it schedules held back, and returns them: each starts when called. */
async function held(fn: () => Promise<unknown>): Promise<(() => void)[]> {
  const real = globalThis.setTimeout;
  const jobs: (() => void)[] = [];
  globalThis.setTimeout = ((f: () => void) => { jobs.push(f); return 0; }) as any;
  try { await fn(); } finally { globalThis.setTimeout = real; }
  return jobs;
}

/** A Vault of more than a page, prod-db in the first and read by Ben, whose closing stopped after that page. */
async function stoppedAfterOnePage() {
  const s = await setup();
  await add(s, s.ana, "prod-db");
  await benRead(s, "prod-db");
  await s.t.run(async (ctx: any) => {
    for (let i = 0; i < VAULT_PAGE + 5; i++) {
      await ctx.db.insert("secrets", { workspace: `team:${s.acme}`, team_id: s.acme, short_id: `sec-9${i}`, name: `filler-${i}`, kind: "key", status: "requested", created_by: s.ana, created_at: 1, updated_by: s.ana, updated_at: 1 });
    }
  });
  await settle(s);
  const preview = () => s.as(s.ana).query(api.vaultAccess.adminsOnlyPreview, { team_id: s.acme });
  const first = await held(() => s.as(s.ana).mutation(api.vaultAccess.setAdminsOnly, { team_id: s.acme, on: true }));
  expect(await preview()).toMatchObject({ on: true, closing: { left: VAULT_PAGE + 6, stopped: false } });
  const later = await held(async () => { for (const job of first) job(); await s.t.finishInProgressScheduledFunctions(); });
  expect(await preview()).toMatchObject({ on: true, closing: { left: 6, stopped: false } });
  await s.t.run(async (ctx: any) => ctx.scheduler.cancel((await ctx.db.query("vault_closings").first()).job));
  for (const job of later) job();
  await settle(s);
  expect(await preview()).toMatchObject({ on: true, closing: { left: 6, stopped: true } });
  return { s, preview };
}

test("a closing that stopped partway says so with what is still open, and pressing on again finishes it", async () => {
  const { s, preview } = await stoppedAfterOnePage();
  expect((await benRead(s, "prod-db")).error).toMatch(/restricted/);
  expect((await show(s, s.ana, "prod-db")).exposed).toBeUndefined();

  await switchOn(s);
  expect(await preview()).toMatchObject({ on: true, closing: null, open: 0 });
  // The value Ben read before the stop is marked out too.
  expect((await show(s, s.ana, "prod-db")).exposed).toBe(true);

  // Finished, on again closes nothing: a secret an admin opened since stays open.
  await s.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("secrets").collect()).find((r: any) => r.name === "filler-3")._id, { access: undefined }));
  await switchOn(s);
  expect(await preview()).toMatchObject({ on: true, closing: null, open: 1, shared: [{ name: "filler-3" }] });
});

test("off partway closes nothing more, and what had closed is still followed through", async () => {
  const { s, preview } = await stoppedAfterOnePage();
  await switchOn(s, false);
  expect(await preview()).toMatchObject({ on: false, closing: null, shared: [], open: 6 });
  expect((await benRead(s, "prod-db")).error).toMatch(/restricted/);
  expect((await show(s, s.ana, "prod-db")).exposed).toBe(true);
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
  // A secret added after he left never reaches his daemon.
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

test("a secret with hundreds of approvals still settles: the loser's end, everyone else's stay, and the copy they read is marked out", async () => {
  const s = await setup();
  await add(s, s.ana, "prod-db");
  await benRead(s, "prod-db");
  const MANY = 450;
  const { row, decision } = await s.t.run(async (ctx: any) => {
    const row = (await ctx.db.query("secrets").collect()).find((r: any) => r.name === "prod-db");
    const conv = (await ctx.db.query("conversations").collect()).find((c: any) => c.short_id === "jx7ben1");
    const decision = await ctx.db.insert("session_decisions", {
      conversation_id: conv._id, session_id: "sess-ben-1", user_id: s.ben, question: "Read prod-db?", options: [{ label: "Approve" }], blocking: true, status: "answered", answer_index: 0, created_at: 1, resolved_at: 1,
    } as any);
    return { row, decision };
  });
  const approve = (user: any, n: number, tag: string, via?: "give") => s.t.run(async (ctx: any) => {
    for (let i = 0; i < n; i++) {
      const conversation_id = await ctx.db.insert("conversations", { user_id: user, team_id: s.acme, agent_type: "claude_code", session_id: `${tag}-${i}`, started_at: 1, updated_at: 1, message_count: 1, is_private: false, status: "active" });
      await ctx.db.insert("secret_approvals", { secret_id: row._id, workspace: row.workspace, conversation_id, decision_id: decision, status: "approved", at: 1, ...(via ? { via } : {}) });
    }
  });
  /** How many approvals each has: Ana, Ben. */
  const left = () => s.t.run(async (ctx: any) => {
    const owners = await Promise.all((await ctx.db.query("secret_approvals").collect()).map(async (a: any) => (await ctx.db.get(a.conversation_id)).user_id));
    return [s.ana, s.ben].map((u) => owners.filter((o) => o === u).length);
  });
  await approve(s.ben, 1, "ben-first");
  await approve(s.ana, MANY, "ana");
  await approve(s.ben, 1, "ben-last");

  await switchOn(s);
  expect((await s.as(s.ana).query(api.vaultAccess.adminsOnlyPreview, { team_id: s.acme })).closing).toBeNull();
  expect(await left()).toEqual([MANY, 0]);
  expect((await show(s, s.ana, "prod-db")).exposed).toBe(true);

  // The same when an admin stops being one, and when one leaves: only leaving ends a Give.
  await setRole(s, s.ben, "admin");
  await approve(s.ben, 1, "ben-admin");
  await approve(s.ben, 1, "ben-given", "give");
  await setRole(s, s.ben, "member");
  expect(await left()).toEqual([MANY, 1]);
  await s.as(s.ana).mutation(api.teams.removeMember, { member_user_id: s.ben, team_id: s.acme });
  await settle(s);
  expect(await left()).toEqual([MANY, 0]);
});

/** ctx with its database reads counted: each query and each get is one of the 4,096 a transaction may make. */
const counted = (ctx: any) => {
  const reads = { n: 0 };
  const db = new Proxy(ctx.db, {
    get: (d, k) => (k === "query" || k === "get" ? (...a: any[]) => { reads.n++; return d[k](...a); } : typeof d[k] === "function" ? d[k].bind(d) : d[k]),
  });
  return { ctx: { ...ctx, db }, reads };
};

test("in a team of 120 with kept versions, no transaction nears the read limit, and the last person's copies are still marked out", async () => {
  const s = await setup();
  const { last, ids } = await s.t.run(async (ctx: any) => {
    let last: any;
    for (let i = 0; i < 118; i++) {
      last = await ctx.db.insert("users", { name: `P${i}` });
      await ctx.db.insert("team_memberships", { user_id: last, team_id: s.acme, role: "member", joined_at: 1 });
    }
    const ids: any[] = [];
    for (let i = 0; i < VAULT_PAGE; i++) {
      const id = await ctx.db.insert("secrets", {
        workspace: `team:${s.acme}`, team_id: s.acme, short_id: `sec-8${i}`, name: `big-${i}`, kind: "key", status: "ready",
        created_by: s.ana, created_at: 1, updated_by: s.ana, updated_at: 1, value_updated_at: 400,
      });
      for (const from of [100, 200, 300]) {
        await ctx.db.insert("secret_versions", { secret_id: id, workspace: `team:${s.acme}`, current_from: from, rotated_at: from + 100, rotated_by: s.ana, expires_at: Date.now() + 1e9 });
      }
      ids.push(id);
    }
    // On the last secret, the last person loaded the second kept value and the current one.
    for (const at of [250, 450]) {
      await ctx.db.insert("secret_events", { secret_id: ids.at(-1), workspace: `team:${s.acme}`, kind: "redaction_sync", actor_user_id: last, at });
    }
    return { last, ids };
  });

  const page = await s.t.run(async (raw: any) => {
    const { ctx, reads } = counted(raw);
    const done = await narrowToAdminsPage(ctx, s.acme, adminsOnlyAccess(), s.ana, null);
    return { ids: done.ids, lost: done.lost, reads: reads.n };
  });
  expect(page.reads).toBeLessThan(1000);
  expect(page.ids).toHaveLength(VAULT_PAGE);
  expect(page.lost).toHaveLength(119);
  expect(page.lost).toContain(last);

  let at: LostAt | null = { secret: 0, person: 0 };
  let steps = 0;
  while (at) {
    const from: LostAt = at;
    const step: { at: LostAt | null; reads: number } = await s.t.run(async (raw: any) => {
      const { ctx, reads } = counted(raw);
      return { at: await settleLost(ctx, page, from), reads: reads.n };
    });
    expect(step.reads).toBeLessThan(2000);
    at = step.at;
    expect(++steps).toBeLessThan(100);
  }
  expect(steps).toBeGreaterThan(1);
  const after = await s.t.run(async (ctx: any) => ({
    secrets: await Promise.all(ids.map((id: any) => ctx.db.get(id))),
    versions: await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", ids.at(-1))).collect(),
  }));
  expect(after.secrets.every((r: any) => r.access.team === "none")).toBe(true);
  expect(after.secrets.map((r: any) => !!r.exposed_at)).toEqual([...Array(VAULT_PAGE - 1).fill(false), true]);
  expect(after.versions.map((v: any) => !!v.exposed_at)).toEqual([false, true, false]);
});

test("someone leaves a Vault of hundreds of secrets their own default access named them on: their grants go at once, no step nears the read limit, and each is settled", async () => {
  const s = await setup();
  const MANY = 400;
  const ids = await s.t.run(async (ctx: any) => {
    // What an admins only Vault gives one Ben added (manage), and one he asked for that Ana filled (use).
    const added = await accessForWrite(ctx, `team:${s.acme}`, adminsOnlyAccess(), s.ben, 1, s.ben);
    const asked = await accessForWrite(ctx, `team:${s.acme}`, adminsOnlyAccess(), s.ana, 1, s.ana, s.ben);
    const ids: any[] = [];
    for (let i = 0; i < MANY; i++) {
      ids.push(await ctx.db.insert("secrets", {
        workspace: `team:${s.acme}`, team_id: s.acme, short_id: `sec-7${i}`, name: `his-${i}`, kind: "key", status: "ready", access: (i % 2 ? asked : added as any).access,
        created_by: s.ben, created_at: 1, updated_by: s.ben, updated_at: 1, value_updated_at: 1,
      }));
    }
    // He loaded the last one.
    await ctx.db.insert("secret_events", { secret_id: ids.at(-1), workspace: `team:${s.acme}`, kind: "redaction_sync", actor_user_id: s.ben, at: 2 });
    return ids;
  });
  const grantsOfBen = () => s.t.run(async (ctx: any) => (await Promise.all(ids.map((id: any) => ctx.db.get(id)))).filter((r: any) => r.access.grants.some((g: any) => g.to.user === s.ben)).length);

  // Each step alone, its reads counted, on a copy that is rolled back.
  class Undo extends Error {}
  await s.t.run(async (raw: any) => {
    const { ctx, reads } = counted(raw);
    const left: LeftSecret[] = await vaultLeave(ctx, s.ben, s.acme);
    expect(left.map((l) => l.was)).toEqual(ids.map((_: any, i: number) => (i % 2 ? "use" : "manage")));
    expect(reads.n).toBeLessThan(20);
    reads.n = 0;
    expect(await settleLeft(ctx, left, s.ben, s.ana, "Ben: left the team")).toBe(VAULT_PAGE);
    expect(reads.n).toBeLessThan(1000);
    throw new Undo();
  }).catch((e: unknown) => { if (!(e instanceof Undo)) throw e; });
  expect(await grantsOfBen()).toBe(MANY);

  await add(s, s.ana, "given-to-ben", { access: { team: "none", grants: [{ to: { admins: true }, role: "manage" }, { to: { user: String(s.ben) }, role: "use" }] } });
  expect((await benRead(s, "given-to-ben")).secrets[0].payload.value).toBe(VALUE);
  const jobs = await held(() => s.as(s.ana).mutation(api.teams.removeMember, { member_user_id: s.ben, team_id: s.acme }));
  // Nothing scheduled has run: he already reads nothing, and coming back finds no grant.
  expect((await benRead(s, "given-to-ben")).error).toBeTruthy();
  expect(await grantsOfBen()).toBe(0);
  await s.t.run((ctx: any) => ctx.db.insert("team_memberships", { user_id: s.ben, team_id: s.acme, role: "member", joined_at: Date.now() }));
  expect((await benRead(s, "given-to-ben")).error).toMatch(/restricted/);

  for (const job of jobs) job();
  await settle(s);
  const after = await s.t.run(async (ctx: any) => ({
    exposed: (await Promise.all(ids.map((id: any) => ctx.db.get(id)))).map((r: any) => !!r.exposed_at),
    told: (await ctx.db.query("secret_events").collect()).filter((e: any) => e.detail === "Ben: left the team").length,
  }));
  expect(after.exposed).toEqual([...Array(MANY - 1).fill(false), true]);
  expect(after.told).toBe(MANY + 1);
  expect((await show(s, s.ana, "given-to-ben")).exposed).toBe(true);
});
