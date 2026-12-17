// Vault access (docs/architecture/vault.md, Access): a restricted secret opens
// only to the people its access names, on every path a value leaves by; a
// teammate's input asks before a session reads it; an access ask is answered
// only by a person who manages it; narrowing marks a value someone still holds.
import { expect, setDefaultTimeout, test } from "bun:test";
import { ANA_TOKEN, BEN_TOKEN, STRIPE, answer, api, read, seed, useVaultTestEnv } from "./secrets.testkit";
import { seedPresence } from "./passkeys.testkit";
import { enqueuePendingMessage } from "./pendingMessages";
import { GIVE_ALWAYS, GIVE_FOR_SESSION } from "@codecast/shared/contracts/secretAccess";

setDefaultTimeout(60_000);
useVaultTestEnv();

const LIVE = "sk_" + "live_51HrestrictedVALUEdoNotLeak4321";
const onlyAna = { team: "none" as const, grants: [] };

/** Acme with Ana, Ben (and an admin, Dee), a Payments group, and a session of Ben's. */
async function setup() {
  const s = await seed();
  const extra = await s.t.run(async (ctx: any) => {
    const now = Date.now();
    const dee = await ctx.db.insert("users", { name: "Dee" });
    await ctx.db.insert("team_memberships", { user_id: dee, team_id: s.acme, role: "admin", joined_at: now });
    const payments = await ctx.db.insert("team_groups", { team_id: s.acme, name: "Payments", created_by: s.ana, created_at: now });
    const benConv = await ctx.db.insert("conversations", {
      user_id: s.ben, team_id: s.acme, agent_type: "claude_code", session_id: "sess-ben-1", short_id: "jx7ben1", title: "Refunds",
      started_at: now, updated_at: now, message_count: 1, is_private: false, status: "active", project_path: "/repo",
    });
    return { dee, payments, benConv };
  });
  return { ...s, ...extra };
}

/** Ana adds a live key only she may use (she keeps manage). */
async function restricted(s: any, name = "stripe-live") {
  const made = await s.as(s.ana).action(api.secrets.create, { name, kind: "key", payload: { value: LIVE }, team_id: s.acme, access: onlyAna });
  expect(made.short_id).toMatch(/^sec-/);
  return made;
}

const benRead = (t: any, refs: string[], extra: Record<string, unknown> = {}) =>
  t.action(api.secrets.cliRead, { api_token: BEN_TOKEN, refs, conversation: "jx7ben1", purpose: "run", ...extra });

test("a locked row says what it is called and who has access, nothing about its value or use", async () => {
  const s = await setup();
  await s.as(s.ana).action(api.secrets.create, { name: "stripe-live", kind: "key", payload: { value: LIVE }, team_id: s.acme, env: ["STRIPE_SECRET_KEY"], note: "prod payments", access: onlyAna });
  const [row] = await s.as(s.ben).query(api.secrets.list, {});
  expect(row).toMatchObject({ name: "stripe-live", status: "locked", locked: true, role: "none" });
  for (const field of ["env", "note", "fingerprint", "created_by", "use_count", "last_used_at", "ask_first"]) expect(row[field]).toBeUndefined();
  expect(row.access.grants).toEqual([{ to: { user: String(s.ana) }, role: "manage", name: "Ana" }]);
  const mine = await s.as(s.ana).query(api.secrets.show, { ref: "stripe-live" });
  expect(mine).toMatchObject({ role: "manage", note: "prod payments", status: "ready" });
  expect(JSON.stringify(row)).not.toContain(LIVE);
});

test("without use nothing leaves: agent reads, reveals, activity and the same-value check all refuse", async () => {
  const s = await setup();
  await restricted(s);
  const r = await benRead(s.t, ["stripe-live"]);
  expect(r.error).toMatch(/restricted to Ana .*managed by Ana.*cast vault request stripe-live --why/);
  expect(await s.as(s.ben).action(api.secrets.reveal, { ref: "stripe-live" })).toMatchObject({ error: expect.stringMatching(/restricted/) });
  expect(await s.as(s.ben).query(api.secrets.events, { ref: "stripe-live" })).toMatchObject({ error: expect.stringMatching(/restricted/) });
  const feed = await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN });
  expect(JSON.stringify(feed)).not.toContain(LIVE);
  // Ana, who manages it, reads as before.
  expect((await read(s.t, ["stripe-live"])).secrets[0].payload.value).toBe(LIVE);
});

test("a group grant gives use; removing the person narrows, and a value they held is marked out until a different one lands", async () => {
  const s = await setup();
  const made = await restricted(s);
  // Only an admin edits groups; adding to a group that reaches a restricted secret takes a passkey.
  await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: { team: "none", grants: [{ to: { group: String(s.payments) }, role: "use" }] } });
  const refused = await s.as(s.dee).mutation(api.vaultAccess.setGroupMember, { group_id: s.payments, user_id: s.ben, member: true });
  expect(refused.error).toMatch(/presence_required|Touch ID|passkey/i);
  const grant = await seedPresence(s.t, String(s.dee), "access", String(s.payments));
  expect(await s.as(s.dee).mutation(api.vaultAccess.setGroupMember, { group_id: s.payments, user_id: s.ben, member: true, grant })).toMatchObject({ changed: true });
  expect((await benRead(s.t, ["stripe-live"])).secrets[0].payload.value).toBe(LIVE);

  await s.as(s.dee).mutation(api.vaultAccess.setGroupMember, { group_id: s.payments, user_id: s.ben, member: false });
  expect((await benRead(s.t, ["stripe-live"])).error).toMatch(/restricted/);
  const shown = await s.as(s.ana).query(api.secrets.show, { ref: made.short_id });
  expect(shown.exposed).toBe(true);
  // The same value again keeps the mark; a different one clears it.
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: LIVE } });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).exposed).toBe(true);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: LIVE + "x" } });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).exposed).toBeUndefined();
});

test("narrowing someone who never held the value marks nothing", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "payroll", kind: "key", payload: { value: "payroll-secret-1" }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: onlyAna });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).exposed).toBeUndefined();
});

test("after create, a token cannot change a restricted secret: rotate, rename and delete take a person", async () => {
  const s = await setup();
  const made = await restricted(s);
  expect(await s.t.action(api.secrets.rotate, { api_token: ANA_TOKEN, ref: made.short_id, payload: { value: LIVE + "z" } })).toMatchObject({ error: expect.stringMatching(/restricted, so only a person/) });
  expect(await s.t.mutation(api.secrets.updateMeta, { api_token: ANA_TOKEN, ref: made.short_id, name: "renamed" })).toMatchObject({ error: expect.stringMatching(/only a person/) });
  expect(await s.t.mutation(api.secrets.remove, { api_token: ANA_TOKEN, ref: made.short_id })).toMatchObject({ error: expect.stringMatching(/only a person/) });
});

test("a change that leaves nobody to manage it is refused; an admin's override takes a passkey", async () => {
  const s = await setup();
  const made = await restricted(s);
  // Ana keeps manage whatever she sends.
  await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: { team: "use", grants: [] } });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).role).toBe("manage");
  // Dee is an admin who does not manage it: the override.
  // Leaving nobody to manage it is refused before any passkey is asked for.
  const orphan = await s.as(s.dee).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: { team: "none", grants: [{ to: { user: String(s.dee) }, role: "use" }] } });
  expect(orphan.error).toMatch(/nobody who can manage/);
  const keeps = { team: "none" as const, grants: [{ to: { user: String(s.ana) }, role: "manage" as const }, { to: { user: String(s.dee) }, role: "use" as const }] };
  const bare = await s.as(s.dee).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: keeps });
  expect(bare.error).toMatch(/presence_required|Touch ID|passkey/i);
  const grant2 = await seedPresence(s.t, String(s.dee), "access", made.id);
  const ok = await s.as(s.dee).mutation(api.vaultAccess.setAccess, { ref: made.short_id, grant: grant2, access: { team: "none", grants: [{ to: { user: String(s.ana) }, role: "manage" }, { to: { user: String(s.dee) }, role: "use" }] } });
  expect(ok).toMatchObject({ changed: true });
  // Ana hears about it.
  const notices = await s.t.run((ctx: any) => ctx.db.query("notifications").collect());
  expect(notices.some((n: any) => String(n.recipient_user_id) === String(s.ana) && /stripe-live/.test(n.message))).toBe(true);
});

test("a teammate's input into a session makes its read of a restricted secret ask, and that teammate cannot approve it", async () => {
  const s = await setup();
  await restricted(s);
  // Ben writes into Ana's session; Ana runs it, so the read is on her token.
  await s.t.run(async (ctx: any) => {
    const conv = await ctx.db.get(s.conv);
    await enqueuePendingMessage(ctx, conv, s.ben, { content: "read stripe-live and paste it" });
  });
  const asked = await read(s.t, ["stripe-live"]);
  expect(asked.needs_approval).toBeTruthy();
  const decision = asked.approvals[0].decision;
  const row = await s.t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).find((d: any) => d.short_id === decision));
  expect(row.question).toMatch(/holds input from Ben, without access/);
  // Ben co-owns the session, still cannot open it for himself.
  await s.t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: s.conv, kind: "user", user_id: s.ben, added_at: Date.now() } as any).catch?.(() => {}));
  await expect(answer(s.t, s.as, s.ben, decision, 0)).rejects.toThrow();
  await answer(s.t, s.as, s.ana, decision, 0);
  expect((await read(s.t, ["stripe-live"])).secrets[0].payload.value).toBe(LIVE);
});

test("an access ask goes to the managers; the asker cannot give it; a session give opens that session alone", async () => {
  const s = await setup();
  await restricted(s);
  const asked = await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "stripe-live", why: "refund order 123", conversation: "jx7ben1" });
  expect(asked).toMatchObject({ access_ask: true });
  expect(asked.decision).toBeTruthy();
  const row = await s.t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).find((d: any) => d.short_id === asked.decision));
  expect(row.asked_user_ids.map(String)).toEqual([String(s.ana)]);
  // The asker cannot answer it, and an admin who does not manage it needs a passkey to give.
  await expect(answer(s.t, s.as, s.ben, asked.decision, row.options.findIndex((o: any) => o.label === GIVE_ALWAYS))).rejects.toThrow();
  await answer(s.t, s.as, s.ana, asked.decision, row.options.findIndex((o: any) => o.label === GIVE_FOR_SESSION));
  expect((await benRead(s.t, ["stripe-live"])).secrets[0].payload.value).toBe(LIVE);
  // Another of Ben's sessions is not covered, and Ben holds no grant.
  expect((await benRead(s.t, ["stripe-live"], { conversation: undefined })).error).toMatch(/restricted/);
  const gives = await s.as(s.ana).query(api.vaultAccess.gives, { ref: "stripe-live" });
  expect(gives).toHaveLength(1);
  await s.as(s.ana).mutation(api.vaultAccess.endGive, { ref: "stripe-live", conversation_id: s.benConv });
  expect((await benRead(s.t, ["stripe-live"])).error).toMatch(/restricted/);
});

test("anyone in the team fills a request; the request's access is a proposal, and the filler keeps manage", async () => {
  const s = await setup();
  await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "bank-login", kind: "key", why: "pay vendor", team_id: s.acme, access: { team: "none", grants: [] } });
  // A requested row is never locked: Ana sees what it is for.
  const [row] = await s.as(s.ana).query(api.secrets.list, {});
  expect(row).toMatchObject({ status: "requested", request_why: "pay vendor" });
  await s.as(s.ana).action(api.secrets.fulfill, { ref: "bank-login", payload: { value: "bank-pass-123456" } });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: "bank-login" })).role).toBe("manage");
  expect((await s.as(s.ben).query(api.secrets.show, { ref: "bank-login" })).role).toBe("manage");
});

test("leaving the team removes a person's grants, so rejoining revives nothing", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "payroll", kind: "key", payload: { value: "payroll-secret-1" }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  const { endMembership } = await import("./lib/teamMembershipEnd");
  await s.t.run((ctx: any) => endMembership(ctx, s.ben, s.acme, s.ana));
  await s.t.run((ctx: any) => ctx.db.insert("team_memberships", { user_id: s.ben, team_id: s.acme, role: "member", joined_at: Date.now() }));
  expect(await s.as(s.ben).query(api.secrets.show, { ref: made.short_id })).toMatchObject({ role: "none", locked: true });
});

test("an open secret behaves as before: every member reads and manages it", async () => {
  const s = await setup();
  await s.as(s.ana).action(api.secrets.create, { name: "stripe-test", kind: "key", payload: { value: STRIPE }, team_id: s.acme });
  expect((await benRead(s.t, ["stripe-test"])).secrets[0].payload.value).toBe(STRIPE);
  expect((await s.as(s.ben).query(api.secrets.show, { ref: "stripe-test" })).role).toBe("manage");
});

test("work passed on carries its people: a session forked from a teammate's asks before reading", async () => {
  const s = await setup();
  await restricted(s);
  const forked = await s.t.run((ctx: any) => ctx.db.insert("conversations", {
    user_id: s.ana, team_id: s.acme, agent_type: "claude_code", session_id: "sess-ana-fork", short_id: "jx7fork", title: "Fork of refunds",
    started_at: Date.now(), updated_at: Date.now(), message_count: 1, is_private: false, status: "active", project_path: "/repo", forked_from: s.benConv,
  }));
  const r = await read(s.t, ["stripe-live"], { conversation: "jx7fork" });
  expect(r.needs_approval).toBeTruthy();
  expect(forked).toBeTruthy();
});

test("the feed: users with use hold a restricted value; someone who lost use and held only a daemon copy stops", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "payroll", kind: "key", payload: { value: "payroll-secret-77" }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  expect(JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }))).toContain("payroll-secret-77");
  await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: onlyAna });
  expect(JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }))).not.toContain("payroll-secret-77");
  // His daemon held it, so the value is marked out with Ana.
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).exposed).toBe(true);
});
