// A pooled login a sharer hides reads as ONE label everywhere the viewer reads it: the account list, the sign-in and
// token answers, the recorded last action, a refusal, a review's account, a team machine's pooled accounts and a
// session's pin. The label is built once over all the viewer's machines and shares, never equals a real profile name
// or another label, and the name sent back resolves to the stored one.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { accountOfRunFor, ownerPinOverlay, poolMasks, REMOVED_SHARE, shareTail } from "./lib/poolLogins";
import { makeMemoGet, stampInboxViewerFields } from "./conversations";
import { readRangePage } from "./syncLog";

const LEAK = /mia\.cole|mia-2/i;
const MAXE = "max.viewer@example.dev";
type Extra = { name?: string; email: string; hide: boolean; copy: string | ((main: string) => string); box?: string };
// The labels a hider's share reads as: the sharer's name and the end of the share's id, never a position.
const login = (id: unknown, name = "Teammate") => `${name} (${shareTail(String(id))})`;
const prof = (id: unknown, name = "teammate", ordinal = 1) => `pool-${name}-${shareTail(String(id))}${ordinal > 1 ? `-${ordinal}` : ""}`;

async function world(o: { miaPatch?: any; shareEmail?: string; copyName?: string; extra?: Extra[]; miaBox?: string; state?: any; spent?: boolean } = {}) {
  const w = await hideWorld(true);
  const now = Date.now();
  const ids = await w.t.run(async (ctx) => {
    if (o.miaPatch) await ctx.db.patch(w.mia, o.miaPatch);
    const shareEmail = o.shareEmail ?? MIA;
    const share = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: shareEmail, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 } as any);
    const host = await ctx.db.insert("team_hosts", { team_id: w.team, name: "Box", host_key: "hk", admin_user_id: w.ada, admin_device_id: "ada-box", admin_linux_user: "ada", platform: "linux", created_at: 1 } as any);
    await ctx.db.insert("team_host_members", { host_id: host, user_id: w.max, linux_user: "max", device_id: "max-box", status: "ready", requested_at: 1 } as any);
    const usage = (p = 10) => ({ fetched_at: now - 1000, session: { percent: p, resets_at: now + 3_600_000 }, weekly: { percent: 41, resets_at: now + 86_400_000 } });
    const own = () => ({ name: "own", email: MAXE, token: { expires_at: now + 1e9 }, usage: usage() });
    const boxes: Record<string, any[]> = { "max-box": [own()], "max-mac": [own()] };
    const extraShares: string[] = [];
    boxes[o.miaBox ?? "max-box"].push({ name: o.copyName ?? "pool-mia.cole", email: shareEmail, pool_share_id: String(share), token: { expires_at: now + 1e9 }, usage: usage(o.spent ? 100 : 10) });
    for (const x of o.extra ?? []) {
      const u = await ctx.db.insert("users", { email: x.email, name: x.name, ...(x.hide ? { hide_email: true } : {}) } as any);
      await ctx.db.insert("team_memberships", { user_id: u, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
      const s = await ctx.db.insert("account_shares", { user_id: u, provider: "claude", email: x.email, holder_device_id: x.email, team_id: w.team, shared_at: 2 } as any);
      extraShares.push(String(s));
      boxes[x.box ?? "max-box"].push({ name: typeof x.copy === "function" ? x.copy(String(share)) : x.copy, email: x.email, pool_share_id: String(s), token: { expires_at: now + 1e9 }, usage: usage() });
    }
    for (const id of ["max-mac", "max-box"]) {
      await ctx.db.insert("devices", { user_id: w.max, device_id: id, label: id, last_seen: now, provider_key_pubkey: "pk", cc_accounts: { active_email: id === "max-box" ? shareEmail : MAXE, active_since: now - 1000, profiles: boxes[id] }, ...(id === "max-box" ? { cc_auto_switch_state: o.state } : {}) } as any);
    }
    return { share, extraShares };
  });
  return { ...w, ...ids };
}
const list = (w: any) => w.as(w.max).query((api as any).accountSwitch.listAccountProfiles, {});
const hosts = (w: any) => w.as(w.max).query(api.teamHosts.list, {});
const sent = (w: any) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).map((c: any) => `${c.command} ${c.target_device_id ?? ""} ${c.args}`).join("\n"));
const pooled = (answer: any, device = "max-box") => answer.devices.find((d: any) => d.device_id === device).profiles.filter((p: any) => p.pool_share_id);
const mine = (rows: any[], w: any) => rows[0].members.find((m: any) => String(m.user_id) === String(w.max));
const SAM = { name: "Sam", email: "sam.b@example.dev", hide: true, copy: "pool-sam.b" };

describe("a share that is gone while its copy is still on a machine", () => {
  test("reads as a removed shared account, in the list and on the team machine", async () => {
    const w = await world();
    await w.t.run(async (c: any) => c.db.delete(w.share));
    const [a, h] = [await list(w), await hosts(w)];
    expect(JSON.stringify([a, h])).not.toMatch(LEAK);
    expect(a.devices.find((d: any) => d.device_id === "max-box").active_email).toBe(`${REMOVED_SHARE} (${shareTail(String(w.share))})`);
  });
  test("the sharer's own un-share leaves nothing readable", async () => {
    const w = await world();
    await w.t.run(async (c: any) => c.db.insert("devices", { user_id: w.mia, device_id: "mia-mac", label: "m", last_seen: Date.now(), cc_accounts: { active_email: MIA, profiles: [{ name: "mia.cole", email: MIA, token: { expires_at: Date.now() + 1e9 } }] } }));
    await w.as(w.mia).mutation((api as any).accountPool.setAccountShares, { email: MIA, device_id: "mia-mac", team_ids: [] });
    expect(await w.t.run(async (c: any) => (await c.db.query("account_shares").collect()).length)).toBe(0);
    expect(JSON.stringify([await list(w), await hosts(w)])).not.toMatch(LEAK);
  });
});

describe("what a copy's recorded state says", () => {
  test("the last action names the label", async () => {
    const w = await world({ state: { last_action: "switch:pool-mia.cole", last_action_at: Date.now() } });
    const a: any = await list(w);
    expect(JSON.stringify(a)).not.toMatch(LEAK);
    expect(a.devices.find((d: any) => d.device_id === "max-box").auto_switch_state.last_action).toBe(`switch:${prof(w.share)}`);
  });
  test("a token flow and a sign-in flow name the label, and so does the reason they quote", async () => {
    const w = await world();
    await w.t.run(async (c: any) => {
      const d = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
      await c.db.patch(d._id, { cc_mint_flow: { status: "rejected", profile: "pool-mia.cole", email: MIA, reason: `${MIA} did not match pool-mia.cole`, started_at: 1 }, cc_login_flow: { status: "pending", email: MIA, profile: "pool-mia.cole", started_at: Date.now() } });
    });
    const a: any = await list(w);
    expect(JSON.stringify(a)).not.toMatch(LEAK);
    expect(a.devices.find((d: any) => d.device_id === "max-box").mint_flow.profile).toBe(prof(w.share));
  });
  test("the account a review ran under, for the person whose machine ran it", async () => {
    const w = await world();
    const r = await w.t.run(async (c: any) => (await accountOfRunFor(c, w.max as any))({ account: "pool-mia.cole", claim_device: "max-box" }));
    expect(r).toBe(prof(w.share));
    expect(await w.t.run(async (c: any) => (await accountOfRunFor(c, w.max as any))({ account: MIA, claim_device: "max-box" }))).toBe(login(w.share));
  });
  test("a session's pin reads as the label on the owner's own read", async () => {
    const w = await world();
    const o: any = await w.t.run(async (c: any) => ownerPinOverlay(c, { user_id: w.max, cc_account: "pool-mia.cole", cc_account_model_pin: { profile: "pool-mia.cole" } }, w.max, "owner"));
    expect(o).toEqual({ cc_account: prof(w.share), cc_account_model_pin: { profile: prof(w.share) } });
    expect(await w.t.run(async (c: any) => ownerPinOverlay(c, { user_id: w.max, cc_account: "pool-mia.cole" }, w.mia, "none"))).toEqual({});
  });
  test("the owner's conversation reads and the sync log carry the label, and only the owner's", async () => {
    const w = await world();
    const conv = await w.t.run((c: any) => c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "sp", short_id: "pinsess", started_at: 1, updated_at: 1, message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code", cc_account: "pool-mia.cole", cc_account_model_pin: { profile: "pool-mia.cole" }, workspace: `team:${w.team}` } as any));
    for (const name of ["getConversation", "getConversationWithMeta"] as const) {
      const r: any = await w.as(w.max).query((api as any).conversations[name], { conversation_id: conv });
      expect(JSON.stringify(r)).not.toMatch(LEAK);
      expect(r.cc_account).toBe(prof(w.share));
    }
    const full: any = await w.as(w.max).query(api.conversations.getConversationPublic, { conversation_id: conv });
    expect(JSON.stringify(full)).not.toMatch(LEAK);
    expect(full.conversation.cc_account).toBe(prof(w.share));
    const owner = `user:${w.max}`;
    await w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: owner, position: 1, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch: { cc_account: "pool-mia.cole", cc_account_model_pin: { profile: "pool-mia.cole", until: 5 } }, access_owner: String(w.max), access_key: owner } as any));
    const page: any = await w.t.run((c: any) => readRangePage(c.db, owner as any, 0, 10, { userId: String(w.max), heldKeys: new Set([owner]) }, { cargo: true }));
    expect(JSON.stringify(page)).not.toMatch(LEAK);
    expect(page.actions[0].patch).toMatchObject({ cc_account: prof(w.share), cc_account_model_pin: { profile: prof(w.share), until: 5 } });
  });
  test("an inbox row of the owner's session carries the label", async () => {
    const w = await world();
    const row: any = {};
    await w.t.run(async (ctx: any) => { await stampInboxViewerFields(row, { user_id: w.max, owner_user_id: w.max, cc_account: "pool-mia.cole" }, w.max, null, makeMemoGet(ctx)); });
    expect(row.cc_account).toBe(prof(w.share));
  });
  test("a refusal that a copy has no room names the label", async () => {
    const w = await world({ spent: true });
    const r = String(await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { email: login(w.share), device_id: "max-box", refuse_spent: true, dry_run: true }).catch((e: any) => e.message ?? e));
    expect(r).toContain(`${login(w.share)} has no room`);
    expect(r).not.toMatch(LEAK);
  });
});

describe("whose address it is", () => {
  test("an alternate address of the sharer is theirs too", async () => {
    const w = await world({ miaPatch: { email: "new@example.dev", alternate_emails: [MIA] } });
    expect(JSON.stringify([await list(w), await hosts(w)])).not.toMatch(LEAK);
  });
  test("a profile name with a number after the part before the @", async () => {
    const w = await world({ miaPatch: { email: "mia-2@example.dev" }, shareEmail: "mia-2@example.dev", copyName: "pool-mia-2" });
    await w.t.run(async (c: any) => c.db.patch(w.share, { profile_name: "mia-2" }));
    const pool: any[] = await w.as(w.max).query((api as any).accountPool.listPool, {});
    expect(JSON.stringify([pool.map((r) => [r.email, r.share_key, r.profile_name]), await list(w), await hosts(w)])).not.toMatch(/mia-2/);
  });
});

describe("the label is stable between what is listed and what is pressed", () => {
  test("two sharers called Sam stay two accounts, and the sign-in sent back by the listed name reaches the right copy", async () => {
    const w = await world({ miaPatch: { name: "Sam" }, miaBox: "max-mac", extra: [SAM] });
    const p = pooled(await list(w))[0];
    expect(p.name).toBe(prof(w.extraShares[0], "sam"));
    await w.as(w.max).mutation(api.accountSwitch.requestLoginFlow, { device_id: "max-box", profile: p.name });
    expect(await sent(w)).toMatch(/"profile":"pool-sam\.b"/);
  });
  test("the team machine offers each pooled account once, and the one it offers switches to the right copy", async () => {
    const w = await world({ miaPatch: { name: "Sam" }, miaBox: "max-mac", extra: [SAM] });
    const h = mine(await hosts(w), w);
    expect(h.pool_accounts).toEqual([login(w.extraShares[0], "Sam")]);
    await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { device_id: "max-box", email: h.pool_accounts[0], continue_blocked: false });
    expect(await sent(w)).toMatch(/"profile":"pool-sam\.b"/);
  });
  test("both on one machine are two rows", async () => {
    const w = await world({ miaPatch: { name: "Sam" }, extra: [SAM] });
    expect(mine(await hosts(w), w).pool_accounts).toEqual([login(w.share, "Sam"), login(w.extraShares[0], "Sam")].sort());
  });
  test("a label that is another profile's real name goes to that profile, and the shown label goes to its copy", async () => {
    const w = await world({ miaPatch: { name: "Mia" }, extra: [{ name: "Mia Zed", email: "mia@example.dev", hide: false, copy: (main) => prof(main, "mia") }] });
    const ps = pooled(await list(w));
    const zed = ps.find((p: any) => p.email === "mia@example.dev");
    const mia = ps.find((p: any) => p.email !== "mia@example.dev");
    expect(zed.name).toBe(prof(w.share, "mia"));
    expect(mia.name).not.toBe(prof(w.share, "mia"));
    await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { device_id: "max-box", profile: zed.name, continue_blocked: false });
    await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { device_id: "max-box", profile: mia.name, continue_blocked: false });
    const s = await sent(w);
    expect(s).toContain(`"profile":"${prof(w.share, "mia")}"`);
    expect(s).toMatch(/"profile":"pool-mia\.cole"/);
  });
  test("a person really called Sam 2 does not take the label of the second Sam", async () => {
    const w = await world({ miaPatch: { name: "Sam" }, extra: [SAM, { name: "Sam 2", email: "third@example.dev", hide: true, copy: "pool-third" }] });
    const ps = pooled(await list(w));
    expect(new Set(ps.map((p: any) => p.email)).size).toBe(3);
    expect(new Set(ps.map((p: any) => p.name)).size).toBe(3);
  });
  test("a real local name wins over a label that spells the same", async () => {
    const w = await world({ extra: [{ email: "ned.park@example.dev", hide: true, copy: (main) => prof(main) }] });
    await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { device_id: "max-box", profile: prof(w.share), continue_blocked: false });
    expect(await sent(w)).toContain(`"profile":"${prof(w.share)}"`);
  });
  test("a token mint, a sign-in and a removal by the listed name reach the stored one", async () => {
    const w = await world();
    const name = pooled(await list(w))[0].name;
    await w.t.run(async (c: any) => {
      const d = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
      await c.db.patch(d._id, { cc_accounts: { ...d.cc_accounts, active_email: MAXE } });
    });
    await w.as(w.max).mutation(api.accountSwitch.requestMintToken, { device_id: "max-box", profile: name });
    await w.as(w.max).mutation(api.accountSwitch.removeSetupToken, { device_id: "max-box", profile: name });
    const r = await w.as(w.max).mutation(api.accountSwitch.removeAccountProfile, { device_id: "max-box", name });
    const s = await sent(w);
    expect(s).toMatch(/"mint":"pool-mia\.cole"/);
    expect(s).toMatch(/"remove_token":"pool-mia\.cole"/);
    expect(s).toMatch(/"remove":"pool-mia\.cole"/);
    expect(JSON.stringify(r)).not.toMatch(LEAK);
  });
  test("a label that no longer stands for one stored name is refused, never guessed", async () => {
    const w = await world();
    const [direct, byDevice, ambiguous] = await w.t.run(async (c: any) => {
      const masks = await poolMasks(c, w.max as any);
      const label = prof(w.share);
      const second = [...(masks as any).nameRaw.get(label)!.entries()];
      (masks as any).nameRaw.get(label).set("max-mac", "pool-other");
      let refused = "";
      try { masks.unName(label); } catch (e: any) { refused = e.message; }
      return [masks.unName(label, "max-box"), second.length, refused];
    });
    expect(direct).toBe("pool-mia.cole");
    expect(byDevice).toBe(1);
    expect(ambiguous).toMatch(/no longer stands for one/);
  });
});

describe("a label belongs to one share", () => {
  const MIA2 = { name: "Mia", email: "mia.two@example.dev", hide: true, copy: "pool-mia.two" };
  test("un-sharing one of two accounts leaves the other's label where it was, and the old label reaches nothing", async () => {
    const w = await world({ miaPatch: { name: "Mia" }, extra: [MIA2] });
    const before = pooled(await list(w)).map((p: any) => p.name).sort();
    expect(before).toEqual([prof(w.share, "mia"), prof(w.extraShares[0], "mia")].sort());
    await w.t.run((c: any) => c.db.delete(w.share));
    const after = pooled(await list(w)).map((p: any) => p.name);
    expect(after).toContain(prof(w.extraShares[0], "mia"));
    expect(after).not.toContain(prof(w.share, "mia"));
    const pressed = await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { profile: prof(w.share, "mia"), device_id: "max-box", continue_blocked: false } as any).then(() => "sent", (e: any) => String(e.message));
    expect(await sent(w)).not.toMatch(/pool-mia\.two/);
    expect(pressed).not.toBe("sent");
  });
  test("a label is the sharer's name and a hash of the share, whoever else shares", async () => {
    const alone = await world({ miaPatch: { name: "Mia" } });
    expect(pooled(await list(alone))[0].name).toBe(prof(alone.share, "mia"));
    expect(pooled(await list(alone))[0].email).toBe(login(alone.share, "Mia"));
    expect(login(alone.share, "Mia")).toMatch(/^Mia \([a-z0-9]{6}\)$/);
  });
});

describe("the model pin and everything it remembers", () => {
  const pin = (w: any) => ({ family: "fable", profile: "pool-mia.cole", at: 1, tried: [{ profile: "pool-mia.cole", at: 1 }, { profile: "own", at: 2 }] });
  test("tried profiles read as labels on the owner's reads, the sync log and the overlay", async () => {
    const w = await world();
    const o: any = await w.t.run(async (c: any) => ownerPinOverlay(c, { user_id: w.max, cc_account: "pool-mia.cole", cc_account_model_pin: pin(w) }, w.max, "owner"));
    expect(o.cc_account_model_pin).toEqual({ family: "fable", profile: prof(w.share), at: 1, tried: [{ profile: prof(w.share), at: 1 }, { profile: "own", at: 2 }] });
    const conv = await w.t.run((c: any) => c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "sp", short_id: "pinsess", started_at: 1, updated_at: 1, message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code", cc_account: "pool-mia.cole", cc_account_model_pin: pin(w), workspace: `team:${w.team}` } as any));
    for (const name of ["getConversation", "getConversationWithMeta"] as const) {
      const r: any = await w.as(w.max).query((api as any).conversations[name], { conversation_id: conv });
      expect(JSON.stringify(r)).not.toMatch(LEAK);
      expect(r.cc_account_model_pin.tried[0].profile).toBe(prof(w.share));
    }
    const owner = `user:${w.max}`;
    await w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: owner, position: 1, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch: { cc_account_model_pin: pin(w) }, access_owner: String(w.max), access_key: owner } as any));
    const page: any = await w.t.run((c: any) => readRangePage(c.db, owner as any, 0, 10, { userId: String(w.max), heldKeys: new Set([owner]) }, { cargo: true }));
    expect(JSON.stringify(page)).not.toMatch(LEAK);
    expect(page.actions[0].patch.cc_account_model_pin.tried[0].profile).toBe(prof(w.share));
  });
  test("a session on a profile that is no pooled copy reads no device, membership or share", async () => {
    const w = await world();
    const reads = async (account: string, held?: any) => w.t.run(async (c: any) => {
      const seen: Record<string, number> = {};
      const db = new Proxy(c.db, { get: (o: any, k: string) => k === "query" ? (t: string) => { seen[t] = (seen[t] ?? 0) + 1; return o.query(t); } : typeof o[k] === "function" ? o[k].bind(o) : o[k] });
      await ownerPinOverlay({ db }, { user_id: w.max, cc_account: account, ...(held ? { cc_account_model_pin: held } : {}) }, w.max, "owner");
      return seen;
    });
    expect(await reads("own")).toEqual({});
    expect(await reads("own", { family: "fable", profile: "own", at: 1, tried: [{ profile: "work", at: 1 }] })).toEqual({});
    const pooledRead = await reads("own", { family: "fable", profile: "own", at: 1, tried: [{ profile: "pool-mia.cole", at: 1 }] });
    expect(pooledRead.devices).toBeUndefined(); // a heartbeat rewrites that row: an open conversation reads device_account_names
    expect(pooledRead.device_account_names).toBe(1);
    expect((await reads("pool-mia.cole")).account_shares).toBeGreaterThan(0);
  });
});
