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
  expect(refused.error).toMatch(/presence_required|passkey/i);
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
  expect(bare.error).toMatch(/presence_required|passkey/i);
  const grant2 = await seedPresence(s.t, String(s.dee), "access", made.id);
  const ok = await s.as(s.dee).mutation(api.vaultAccess.setAccess, { ref: made.short_id, grant: grant2, access: { team: "none", grants: [{ to: { user: String(s.ana) }, role: "manage" }, { to: { user: String(s.dee) }, role: "use" }] } });
  expect(ok).toMatchObject({ changed: true });
  // Ana hears about it.
  const notices = await s.t.run((ctx: any) => ctx.db.query("notifications").collect());
  expect(notices.some((n: any) => String(n.recipient_user_id) === String(s.ana) && /stripe-live/.test(n.message))).toBe(true);
});

test("an admin's override that lets someone manage, with no change to who uses it, is told to its managers", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "stripe-live", kind: "key", payload: { value: LIVE }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  const access = { team: "none" as const, grants: [{ to: { user: String(s.ana) }, role: "manage" as const }, { to: { user: String(s.ben) }, role: "manage" as const }] };
  const grant = await seedPresence(s.t, String(s.dee), "access", made.id);
  expect(await s.as(s.dee).mutation(api.vaultAccess.setAccess, { ref: made.short_id, grant, access })).toMatchObject({ changed: true });
  const notices = await s.t.run((ctx: any) => ctx.db.query("notifications").collect());
  expect(notices.some((n: any) => String(n.recipient_user_id) === String(s.ana) && /let Ben manage stripe-live/.test(n.message))).toBe(true);
});

test("a restricted sign-in takes a token's cookies back only from someone whose agents signed in with its current value", async () => {
  const s = await setup();
  const cookie = { name: "sid", value: "cookie-1", domain: "app.example.com", path: "/", secure: true, httpOnly: true };
  const made = await s.as(s.ana).action(api.secrets.create, { name: "app", kind: "signin", payload: { cookies: [cookie], captured_from: "chrome" }, sites: ["app.example.com"], team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  const seen = (await s.t.run((ctx: any) => ctx.db.get(made.id))).value_updated_at;
  const refresh = (value: string, at: number) => s.t.action(api.secrets.refresh, { api_token: BEN_TOKEN, ref: "app", payload: { cookies: [{ ...cookie, value }], captured_from: "agent-browser" }, expected_updated_at: at });
  expect((await refresh("bens-own-session", seen)).error).toMatch(/restricted: a browser writes its cookies back only after/);
  const got = await benRead(s.t, ["app"], { purpose: "signin" });
  expect(got.secrets[0].payload.cookies[0].value).toBe("cookie-1");
  const ok = await refresh("cookie-2", got.secrets[0].value_updated_at);
  expect(ok.error).toBeUndefined();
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
  expect(row.question).toBe("Allow a restricted key? The session gave no reason.");
  expect(row.context_md).toStartWith("**Risk:** Some text in this session came from people or agents who may not use this key");
  expect(row.context_md).toContain("**Who may not use it but has text here:** Ben.");
  // Ben co-owns the session, still cannot open it for himself.
  await s.t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: s.conv, kind: "user", user_id: s.ben, added_at: Date.now() } as any).catch?.(() => {}));
  await expect(answer(s.t, s.as, s.ben, decision, 0)).rejects.toThrow();
  await answer(s.t, s.as, s.ana, decision, 0);
  expect((await read(s.t, ["stripe-live"])).secrets[0].payload.value).toBe(LIVE);
});

test("two restricted keys asked for with one reason get two cards; a rewrite keeps who has text in the session", async () => {
  const s = await setup();
  await restricted(s);
  await s.as(s.ana).action(api.secrets.create, { name: "other-key", kind: "key", payload: { value: "other-value-123456" }, team_id: s.acme, access: { team: "none", grants: [] } });
  await s.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(s.conv), s.ben, { content: "hello" }));
  const why = "Check that the two keys still open.";
  const [first, second] = [await read(s.t, ["stripe-live"], { why }), await read(s.t, ["other-key"], { why })];
  expect(second.error).toBeUndefined();
  expect(second.needs_approval.decision).not.toBe(first.needs_approval.decision);
  // Both open cards carry the same title; approving one opens its own key alone.
  await answer(s.t, s.as, s.ana, second.needs_approval.decision, 0);
  expect((await read(s.t, ["other-key"])).secrets).toHaveLength(1);
  expect((await read(s.t, ["stripe-live"])).needs_approval.decision).toBe(first.needs_approval.decision);
  await read(s.t, ["stripe-live"], { why: "Refund order 456 for Ana." });
  const row = await s.t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).find((d: any) => d.short_id === first.needs_approval.decision));
  expect(row.question).toBe("Allow a restricted key? “Refund order 456 for Ana.” (the session's words)");
  expect(row.context_md).toContain("has text here:** Ben.");
});

test("a credential pasted into the reason reaches neither the card nor the stored approval", async () => {
  const s = await setup();
  await restricted(s);
  await s.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(s.conv), s.ben, { content: "hello" }));
  const pasted = "sk_" + "live_" + "abcdefghij0123456789ABCD";
  await read(s.t, ["stripe-live"], { why: `Check the old key ${pasted} still works.` });
  const kept = await s.t.run(async (ctx: any) => [await ctx.db.query("secret_approvals").collect(), await ctx.db.query("session_decisions").collect()]);
  expect(kept[1][0].question).toContain("Check the old key");
  expect(JSON.stringify(kept)).not.toContain(pasted);
});

test("a card filed in the old words is rewritten with its reason kept", async () => {
  const s = await setup();
  await restricted(s);
  await s.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(s.conv), s.ben, { content: "hello" }));
  const asked = await read(s.t, ["stripe-live"], { why: "x" });
  const { row, refreshed } = await s.t.run(async (ctx: any) => {
    const { refreshApprovalDecision } = await import("./lib/secretApprovals");
    const approval = await ctx.db.query("secret_approvals").first();
    await ctx.db.patch(approval._id, { purpose: undefined, why: undefined });
    await ctx.db.patch(approval.decision_id, { question: "Wire up billing asks to use stripe-live · holds input from Ben, without access", context_md: "Why: refund order 123\n\nand check it\n\nstripe-live (sec-1) is restricted." });
    return { refreshed: await refreshApprovalDecision(ctx, approval.decision_id), row: await ctx.db.get(approval.decision_id) };
  });
  expect(refreshed).toBe(true);
  expect(asked.needs_approval.decision).toBe(row.short_id);
  expect(row.question).toBe("Allow a restricted key? “refund order 123 and check it” (the session's words)");
});

test("the card never carries the key's note: only a viewer who may use the key reads it, in the detail", async () => {
  const s = await setup();
  await restricted(s);
  await s.as(s.ana).mutation(api.secrets.updateMeta, { ref: "stripe-live", note: "Opens the live **payments** account" });
  await s.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(s.conv), s.ben, { content: "hello" }));
  const asked = await read(s.t, ["stripe-live"], { why: "Refund order 123 for Ana." });
  const ref = { decision_id: asked.needs_approval.decision };
  const mine = await s.as(s.ana).query(api.sessionDecisions.getWithDoc, ref);
  expect(mine.doc.content).toBe("**What stripe-live opens, as its Vault record puts it:** “Opens the live payments account”");
  expect(JSON.stringify(mine.decision)).not.toContain("payments");
  // Ben may read Ana's session, so he reads the card, without the note.
  const his = await s.as(s.ben).query(api.sessionDecisions.getWithDoc, ref);
  expect(his.decision.question).toContain("restricted key");
  expect(JSON.stringify(his)).not.toContain("payments");
});

test("an access ask goes to the managers; the asker cannot give it; a session give opens that session alone", async () => {
  const s = await setup();
  await restricted(s);
  const asked = await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "stripe-live", why: "refund order 123", conversation: "jx7ben1" });
  expect(asked).toMatchObject({ access_ask: true });
  expect(asked.decision).toBeTruthy();
  const row = await s.t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).find((d: any) => d.short_id === asked.decision));
  expect(row.asked_user_ids.map(String)).toEqual([String(s.ana)]);
  // The card offers a session give and a decline; a lasting grant is made in the Access section, through its confirm.
  expect(row.options.map((o: any) => o.label)).not.toContain(GIVE_ALWAYS);
  // The asker cannot rewrite it: reordered options would turn a Decline into a give.
  const swapped = [...row.options].reverse();
  expect((await s.t.mutation(api.sessionDecisions.edit, { api_token: BEN_TOKEN, decision_id: String(row._id), options: swapped })).error).toMatch(/access ask is filed by the Vault/);
  expect((await s.t.mutation(api.sessionDecisions.ask, { api_token: BEN_TOKEN, session_id: "sess-ben-1", question: row.question, options: swapped, blocking: true })).error).toMatch(/access ask is filed by the Vault/);
  expect((await s.t.run((ctx: any) => ctx.db.get(row._id))).options).toEqual(row.options);
  // The asker cannot answer it.
  await expect(answer(s.t, s.as, s.ben, asked.decision, row.options.findIndex((o: any) => o.label === GIVE_FOR_SESSION))).rejects.toThrow();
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

test("a fill that narrows the proposal still leaves the person who asked able to use it", async () => {
  const s = await setup();
  await s.t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "bank-key", kind: "key", why: "pay vendor", team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  await s.as(s.dee).action(api.secrets.fulfill, { ref: "bank-key", payload: { value: "bank-key-value-9876" }, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: "bank-key" })).role).toBe("use");
  expect((await s.as(s.dee).query(api.secrets.show, { ref: "bank-key" })).role).toBe("manage");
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

test("a session's own workers reporting in never crowd out the teammate it was forked from", async () => {
  const s = await setup();
  await restricted(s);
  const now = Date.now();
  const base = { user_id: s.ana, team_id: s.acme, agent_type: "claude_code", started_at: now, updated_at: now, message_count: 1, is_private: false, status: "active", project_path: "/repo" };
  await s.t.run(async (ctx: any) => {
    const fork = await ctx.db.insert("conversations", { ...base, session_id: "sess-ana-fork", short_id: "jx7fork", title: "Fork of refunds", forked_from: s.benConv });
    for (let i = 0; i < 9; i++) {
      const worker = await ctx.db.insert("conversations", { ...base, session_id: `sess-w${i}`, short_id: `jx7wk${i}`, title: `Worker ${i}`, parent_conversation_id: fork });
      await enqueuePendingMessage(ctx, await ctx.db.get(fork), s.ana, { content: `done ${i}`, from_conversation_id: worker });
    }
  });
  expect((await read(s.t, ["stripe-live"], { conversation: "jx7fork" })).needs_approval).toBeTruthy();
});

test("a send from a session holding a teammate's input carries that teammate into the session it reaches", async () => {
  const s = await setup();
  await restricted(s);
  const now = Date.now();
  await s.t.run(async (ctx: any) => {
    const fork = await ctx.db.insert("conversations", { user_id: s.ana, team_id: s.acme, agent_type: "claude_code", session_id: "sess-ana-fork", short_id: "jx7fork", title: "Fork of refunds", started_at: now, updated_at: now, message_count: 1, is_private: false, status: "active", project_path: "/repo", forked_from: s.benConv });
    await enqueuePendingMessage(ctx, await ctx.db.get(s.conv), s.ana, { content: "here is what Ben said", from_conversation_id: fork });
  });
  const asked = await read(s.t, ["stripe-live"]);
  expect(asked.needs_approval).toBeTruthy();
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

test("the feed keeps an older value only for whoever it reached while it was current", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "payroll", kind: "key", payload: { value: "payroll-v1-0001" }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  expect((await benRead(s.t, [made.short_id])).secrets[0].payload.value).toBe("payroll-v1-0001");
  await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: onlyAna });
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: "payroll-v2-0002" } });
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: "payroll-v3-0003" } });
  const feed = JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }));
  // His agent read the first value, so it stays redacted; the second and third never reached him.
  expect(feed).toContain("payroll-v1-0001");
  expect(feed).not.toContain("payroll-v2-0002");
  expect(feed).not.toContain("payroll-v3-0003");
  // The oldest kept value purged (expiry) leaves the next one's window where it was.
  await s.t.run(async (ctx: any) => {
    const [oldest] = await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", made.id)).collect();
    await ctx.db.delete(oldest._id);
  });
  expect(JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }))).not.toContain("payroll-v2-0002");
});

test("a restore deletes the version it brings back, and the value after it still stays out of a non-holder's feed", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "payroll", kind: "key", payload: { value: "payroll-v1-0001" }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  expect((await benRead(s.t, [made.short_id])).secrets[0].payload.value).toBe("payroll-v1-0001");
  await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: onlyAna });
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: "payroll-v2-0002" } });
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: "payroll-v3-0003" } });
  const v1 = await s.t.run(async (ctx: any) => (await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", made.id)).collect())[0]);
  expect(await s.as(s.ana).action(api.secrets.restore, { ref: made.short_id, version: String(v1._id) })).toMatchObject({ short_id: made.short_id });
  const feed = JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }));
  expect(feed).not.toContain("payroll-v2-0002");
  expect(feed).not.toContain("payroll-v3-0003");
});

test("a teammate's message into a given session leaves the give standing", async () => {
  const s = await setup();
  await restricted(s);
  const asked = await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "stripe-live", why: "refund order 123", conversation: "jx7ben1" });
  const row = await s.t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).find((d: any) => d.short_id === asked.decision));
  await answer(s.t, s.as, s.ana, asked.decision, row.options.findIndex((o: any) => o.label === GIVE_FOR_SESSION));
  // Dee, who has no access, writes into Ben's session.
  await s.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(s.benConv), s.dee, { content: "nice work" }));
  expect((await benRead(s.t, ["stripe-live"])).secrets[0].payload.value).toBe(LIVE);
  expect(await s.as(s.ana).query(api.vaultAccess.gives, { ref: "stripe-live" })).toHaveLength(1);
});

test("giving the asker use closes their ask and tells their session", async () => {
  const s = await setup();
  const made = await restricted(s);
  await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "stripe-live", why: "refund order 123", conversation: "jx7ben1" });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).access_asks).toHaveLength(1);
  await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).access_asks).toBeUndefined();
  const decisions = await s.t.run((ctx: any) => ctx.db.query("session_decisions").collect());
  expect(decisions.every((d: any) => d.status !== "pending")).toBe(true);
  const told = await s.t.run((ctx: any) => ctx.db.query("pending_messages").collect());
  expect(told.some((m: any) => String(m.conversation_id) === String(s.benConv) && /stripe-live/.test(m.content))).toBe(true);
});

test("an ask with no session is declined from the web, and holds the asker's next ask for a day", async () => {
  const s = await setup();
  const made = await restricted(s);
  const asked = await s.as(s.ben).mutation(api.secrets.request, { name: "stripe-live", why: "look at the dashboard", team_id: s.acme });
  expect(asked).toMatchObject({ access_ask: true });
  expect(asked.decision).toBeUndefined();
  expect(await s.as(s.ben).mutation(api.vaultAccess.declineAsk, { ref: made.short_id, user_id: s.ben })).toMatchObject({ error: expect.any(String) });
  expect(await s.as(s.ana).mutation(api.vaultAccess.declineAsk, { ref: made.short_id, user_id: s.ben })).toMatchObject({ declined: 1 });
  expect(await s.as(s.ben).mutation(api.secrets.request, { name: "stripe-live", why: "again", team_id: s.acme })).toMatchObject({ error: expect.stringMatching(/declined/) });
});

test("a capture the person asked for vouches for one write of a restricted sign-in, once", async () => {
  const s = await setup();
  const jar = (v: string) => ({ cookies: [{ name: "sid", value: v, domain: ".bank.test", path: "/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1000) + 86400 }], captured_from: "chrome" });
  const made = await s.as(s.ana).action(api.secrets.create, { name: "bank", kind: "signin", payload: jar("first-session-value"), sites: ["bank.test"], team_id: s.acme, access: onlyAna });
  // A token alone cannot replace a restricted secret's value.
  expect(await s.t.action(api.secrets.rotate, { api_token: ANA_TOKEN, ref: made.short_id, payload: jar("second-session-value") })).toMatchObject({ error: expect.stringMatching(/only a person/) });
  const device = await s.t.run((ctx: any) => ctx.db.insert("devices", { user_id: s.ana, device_id: "lap1", platform: "darwin", last_heartbeat: Date.now(), created_at: Date.now() } as any));
  expect(device).toBeTruthy();
  const cmd = await s.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: s.ana, command: "vault_capture_signin", person_asked: true, args: JSON.stringify({ site: "bank.test", team_id: s.acme }), created_at: Date.now() } as any));
  const vouch = String(cmd);
  expect(await s.t.action(api.secrets.rotate, { api_token: ANA_TOKEN, ref: made.short_id, payload: jar("second-session-value"), vouch })).toMatchObject({ short_id: made.short_id });
  expect(await s.t.action(api.secrets.rotate, { api_token: ANA_TOKEN, ref: made.short_id, payload: jar("third-session-value"), vouch })).toMatchObject({ error: expect.stringMatching(/only a person/) });
});

test("a Save sign-in's Who can use it holds when the laptop's daemon creates the sign-in without it", async () => {
  const s = await setup();
  const jar = { cookies: [{ name: "sid", value: "bank-session-cookie-1", domain: ".bank.test", path: "/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1000) + 86400 }], captured_from: "chrome" };
  await s.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: s.ana, command: "vault_capture_signin", person_asked: true, args: JSON.stringify({ site: "bank.test", team_id: s.acme, access: onlyAna }), created_at: Date.now() } as any));
  // An older daemon parses only site, name and workspace, so it creates with no access.
  const made = await s.t.action(api.secrets.create, { api_token: ANA_TOKEN, name: "bank", kind: "signin", payload: jar, sites: ["bank.test"], team_id: s.acme });
  expect(made.short_id).toMatch(/^sec-/);
  expect(await s.as(s.ben).query(api.secrets.show, { ref: made.short_id })).toMatchObject({ role: "none", locked: true });
});

test("only a Save sign-in the person pressed vouches, and only for the sign-in it names", async () => {
  const s = await setup();
  const jar = (v: string) => ({ cookies: [{ name: "sid", value: v, domain: ".bank.test", path: "/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1000) + 86400 }], captured_from: "chrome" });
  const made = await s.as(s.ana).action(api.secrets.create, { name: "bank", kind: "signin", payload: jar("first-session-value"), sites: ["bank.test"], team_id: s.acme, access: onlyAna });
  const insert = (fields: Record<string, unknown>, args: Record<string, unknown>) =>
    s.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: s.ana, command: "vault_capture_signin", args: JSON.stringify(args), created_at: Date.now(), ...fields } as any));
  const tryWith = async (cmd: unknown) => s.t.action(api.secrets.rotate, { api_token: ANA_TOKEN, ref: made.short_id, payload: jar("token-written-value"), vouch: String(cmd) });
  // Autofill's capture for an agent's request (no person pressed anything).
  expect(await tryWith(await insert({}, { site: "bank.test", name: "bank-two", team_id: s.acme }))).toMatchObject({ error: expect.stringMatching(/only a person/) });
  // A person's Save sign-in for another sign-in on the same site, or for their personal one.
  expect(await tryWith(await insert({ person_asked: true }, { site: "bank.test", name: "bank-two", team_id: s.acme }))).toMatchObject({ error: expect.stringMatching(/only a person/) });
  expect(await tryWith(await insert({ person_asked: true }, { site: "bank.test", name: "bank", personal: true }))).toMatchObject({ error: expect.stringMatching(/only a person/) });
  // The person's own Save sign-in of this one.
  expect(await tryWith(await insert({ person_asked: true }, { site: "bank.test", name: "bank", team_id: s.acme }))).toMatchObject({ short_id: made.short_id });
});

test("Run pressed on an agent's save-signin card replaces a restricted sign-in once, as the person's write", async () => {
  const s = await setup();
  const jar = (v: string) => ({ cookies: [{ name: "sid", value: v, domain: ".bank.test", path: "/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1000) + 86400 }], captured_from: "chrome" });
  const made = await s.as(s.ana).action(api.secrets.create, { name: "bank", kind: "signin", payload: jar("first-session-value"), sites: ["bank.test"], team_id: s.acme, access: onlyAna });
  const card = (argv: string[], state = "running") => s.t.run((ctx: any) => ctx.db.insert("session_decisions", {
    conversation_id: s.conv, session_id: "sess-ana-1", user_id: s.ana, question: "Save your sign-in?", options: [{ label: "Run" }, { label: "Don't run" }],
    blocking: true, status: "answered", answer_index: 0, created_at: Date.now(), resolved_at: Date.now(), run: { argv, state },
  } as any));
  const rotate = (v: string) => s.t.action(api.secrets.rotate, { api_token: ANA_TOKEN, ref: made.short_id, payload: jar(v) });
  // A card for another sign-in on the site, or a finished run, vouches for nothing.
  await card(["vault", "save-signin", "bank.test", "--from-chrome", "--name", "bank-two", "--team", String(s.acme)]);
  await card(["vault", "save-signin", "bank.test", "--from-chrome", "--name", "bank", "--team", String(s.acme)], "done");
  expect(await rotate("second-session-value")).toMatchObject({ error: expect.stringMatching(/only a person/) });
  await card(["vault", "save-signin", "bank.test", "--from-chrome", "--name", "bank", "--team", String(s.acme)]);
  expect(await rotate("second-session-value")).toMatchObject({ short_id: made.short_id });
  expect(await rotate("third-session-value")).toMatchObject({ error: expect.stringMatching(/only a person/) });
});

test("Save sign-in on the web marks its capture as the person's; a check does not", async () => {
  const s = await setup();
  await s.t.run((ctx: any) => ctx.db.insert("devices", { user_id: s.ana, device_id: "lap1", label: "Ana's laptop", platform: "darwin", last_seen: Date.now() } as any));
  await s.as(s.ana).mutation(api.secrets.requestSigninCapture, { site: "bank.test", team_id: s.acme, device_id: "lap1", check: true });
  await s.as(s.ana).mutation(api.secrets.requestSigninCapture, { site: "bank.test", team_id: s.acme, device_id: "lap1" });
  const rows = await s.t.run((ctx: any) => ctx.db.query("daemon_commands").collect());
  expect(rows.map((r: any) => [r.command, !!r.person_asked])).toEqual([["vault_check_signin", false], ["vault_capture_signin", true]]);
});

test("a capture the daemon already reported vouches for nothing", async () => {
  const s = await setup();
  const jar = (v: string) => ({ cookies: [{ name: "sid", value: v, domain: ".bank.test", path: "/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1000) + 86400 }], captured_from: "chrome" });
  const made = await s.as(s.ana).action(api.secrets.create, { name: "bank", kind: "signin", payload: jar("first-session-value"), sites: ["bank.test"], team_id: s.acme, access: onlyAna });
  const cmd = await s.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: s.ana, command: "vault_capture_signin", person_asked: true, args: JSON.stringify({ site: "bank.test", team_id: s.acme }), created_at: Date.now(), executed_at: Date.now(), error: "Chrome is not signed in" } as any));
  expect(await s.t.action(api.secrets.rotate, { api_token: ANA_TOKEN, ref: made.short_id, payload: jar("second-session-value"), vouch: String(cmd) })).toMatchObject({ error: expect.stringMatching(/only a person/) });
});

test("anyone in the team declines an open request; a stored value is its managers' to delete", async () => {
  const s = await setup();
  await s.t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "vendor-key", why: "pay vendor", team_id: s.acme, access: onlyAna });
  expect(await s.as(s.ben).mutation(api.secrets.remove, { ref: "vendor-key", only: "requested" })).toMatchObject({ removed: true });
  await restricted(s);
  expect(await s.as(s.ben).mutation(api.secrets.remove, { ref: "stripe-live" })).toMatchObject({ error: expect.stringMatching(/restricted/) });
});

const decisionOf = (s: any, shortId: string) => s.t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).find((d: any) => d.short_id === shortId));
const leave = async (s: any, who: any) => {
  const { endMembership } = await import("./lib/teamMembershipEnd");
  await s.t.run((ctx: any) => endMembership(ctx, who, s.acme, s.ana));
};
const rejoin = (s: any, who: any) => s.t.run((ctx: any) => ctx.db.insert("team_memberships", { user_id: who, team_id: s.acme, role: "member", joined_at: Date.now() }));

test("leaving takes a person out of their groups even before the team restricts anything", async () => {
  const s = await setup();
  await s.t.run((ctx: any) => ctx.db.insert("team_group_members", { group_id: s.payments, team_id: s.acme, user_id: s.ben, added_by: s.ana, added_at: Date.now() }));
  await leave(s, s.ben);
  expect(await s.t.run(async (ctx: any) => (await ctx.db.query("team_group_members").collect()).length)).toBe(0);
  await rejoin(s, s.ben);
  const made = await s.as(s.ana).action(api.secrets.create, { name: "payroll", kind: "key", payload: { value: "payroll-secret-1" }, team_id: s.acme, access: { team: "none", grants: [{ to: { group: String(s.payments) }, role: "use" }] } });
  expect((await s.as(s.ben).query(api.secrets.show, { ref: made.short_id })).role).toBe("none");
});

test("leaving ends a session give and withdraws an open access ask, so rejoining revives neither", async () => {
  const s = await setup();
  await restricted(s);
  const given = await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "stripe-live", why: "refund", conversation: "jx7ben1" });
  const card = await decisionOf(s, given.decision);
  await answer(s.t, s.as, s.ana, given.decision, card.options.findIndex((o: any) => o.label === GIVE_FOR_SESSION));
  await restricted(s, "payroll");
  const asked = await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "payroll", why: "pay run", conversation: "jx7ben1" });
  await leave(s, s.ben);
  expect((await decisionOf(s, asked.decision)).status).not.toBe("pending");
  await rejoin(s, s.ben);
  expect((await benRead(s.t, ["stripe-live"])).secrets).toBeUndefined();
});

test("deleting a secret withdraws the access asks open on it", async () => {
  const s = await setup();
  await restricted(s);
  const asked = await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "stripe-live", why: "refund", conversation: "jx7ben1" });
  expect(await s.as(s.ana).mutation(api.secrets.remove, { ref: "stripe-live" })).toMatchObject({ removed: true });
  expect((await decisionOf(s, asked.decision)).status).not.toBe("pending");
  expect(await s.t.run(async (ctx: any) => (await ctx.db.query("secret_access_asks").collect()).length)).toBe(0);
});

test("a session give carries the value it opened, not the kept values that never reached the person", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "stripe-live", kind: "key", payload: { value: "old-value-v1-000111" }, team_id: s.acme, access: onlyAna });
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: "new-value-v2-000222" } });
  await Bun.sleep(5);
  const asked = await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "stripe-live", why: "refund", conversation: "jx7ben1" });
  const card = await decisionOf(s, asked.decision);
  await answer(s.t, s.as, s.ana, asked.decision, card.options.findIndex((o: any) => o.label === GIVE_FOR_SESSION));
  expect((await benRead(s.t, ["stripe-live"])).secrets[0].payload.value).toBe("new-value-v2-000222");
  const feed = JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }));
  expect(feed).toContain("new-value-v2-000222");
  expect(feed).not.toContain("old-value-v1-000111");
});

test("a restored value stays in the feed of whoever it reached before, and counts toward their exposure", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "payroll", kind: "key", payload: { value: "payroll-v1-0001" }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "use" }] } });
  await benRead(s.t, [made.short_id]);
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: "payroll-v2-0002" } });
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.restore, { ref: made.short_id });
  // He still has use: the restored value is the one he read, so taking it away marks it out.
  const narrowed = await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: onlyAna });
  expect(narrowed).toMatchObject({ changed: true, holders: 1 });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).exposed).toBe(true);
  const feed = JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }));
  expect(feed).toContain("payroll-v1-0001");
  expect(feed).not.toContain("payroll-v2-0002");
  // A new value has no earlier spans: it never reached him.
  await Bun.sleep(5);
  await s.as(s.ana).action(api.secrets.rotate, { ref: made.short_id, payload: { value: "payroll-v3-0003" } });
  const after = JSON.stringify(await s.t.action(api.secrets.redactionValues, { api_token: BEN_TOKEN }));
  expect(after).toContain("payroll-v1-0001");
  expect(after).not.toContain("payroll-v3-0003");
});

test("--only sets access only where a value first lands: a repeated request or a renewal refuses it", async () => {
  const s = await setup();
  await s.t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "prod-db", why: "migrate", team_id: s.acme });
  expect((await s.t.mutation(api.secrets.request, { api_token: BEN_TOKEN, name: "prod-db", why: "backfill", team_id: s.acme, access: onlyAna })).error).toMatch(/already requested .* without --only/);
  await s.as(s.ana).action(api.secrets.create, { name: "stripe-test", kind: "key", payload: { value: "sk_test_value_0001" }, team_id: s.acme });
  expect((await s.t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "stripe-test", renew: true, why: "401", access: onlyAna })).error).toMatch(/--only sets who can use a new secret/);
});

test("a manager steps down by lowering their own grant while someone else manages it; restricting keeps the one who restricts", async () => {
  const s = await setup();
  const made = await s.as(s.ana).action(api.secrets.create, { name: "k", kind: "key", payload: { value: "some-value-000555" }, team_id: s.acme, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "manage" }] } });
  const down = await s.as(s.ana).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: { team: "none", grants: [{ to: { user: String(s.ben) }, role: "manage" }, { to: { user: String(s.ana) }, role: "use" }] } });
  expect(down).toMatchObject({ changed: true });
  expect((await s.as(s.ana).query(api.secrets.show, { ref: made.short_id })).role).toBe("use");
  // Ben, the last manager, cannot step down.
  expect((await s.as(s.ben).mutation(api.vaultAccess.setAccess, { ref: made.short_id, access: { team: "none", grants: [{ to: { user: String(s.ana) }, role: "use" }, { to: { user: String(s.ben) }, role: "use" }] } })).error).toMatch(/nobody who can manage/);
  // An open secret restricted by someone who managed it through the team keeps them on Can manage.
  const open = await s.as(s.ana).action(api.secrets.create, { name: "open-key", kind: "key", payload: { value: "some-value-000666" }, team_id: s.acme });
  expect(await s.as(s.ben).mutation(api.vaultAccess.setAccess, { ref: open.short_id, access: { team: "none", grants: [{ to: { group: String(s.payments) }, role: "use" }] } })).toMatchObject({ changed: true });
  expect((await s.as(s.ben).query(api.secrets.show, { ref: open.short_id })).role).toBe("manage");
});
