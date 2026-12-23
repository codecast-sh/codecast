// #602 round 2: a pooled account is signed in under its sharer's login, and the copy's profile is named after the part
// before the @ (pool-mia.cole). The person who draws on it reads neither once the sharer hides the login: the account
// list, the machine list, the switch notice, the trial quota and the sign-in answer name the sharer instead.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { accountOfRunFor, poolMasks, shareTail } from "./lib/poolLogins";
import { trialQuota } from "./lineTrial";

const NED = "ned.park@example.dev";

async function world(hide: boolean, opts: { second?: boolean; active?: "pool" | "own" } = {}) {
  const w = await hideWorld(hide);
  const now = Date.now();
  const ids = await w.t.run(async (ctx) => {
    const ned = opts.second ? await ctx.db.insert("users", { email: NED, hide_email: true } as any) : null;
    if (ned) await ctx.db.insert("team_memberships", { user_id: ned, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
    const mine = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: MIA, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 } as any);
    const nedShare = ned ? await ctx.db.insert("account_shares", { user_id: ned, provider: "claude", email: NED, holder_device_id: "ned-mac", team_id: w.team, shared_at: 2 } as any) : null;
    const host = await ctx.db.insert("team_hosts", { team_id: w.team, name: "Box", host_key: "hk", admin_user_id: w.ada, admin_device_id: "ada-box", admin_linux_user: "ada", platform: "linux", created_at: 1 } as any);
    await ctx.db.insert("team_host_members", { host_id: host, user_id: w.max, linux_user: "max", device_id: "max-box", status: "ready", requested_at: 1 } as any);
    const usage = { fetched_at: now - 1000, session: { percent: 10, resets_at: now + 3_600_000 }, weekly: { percent: 41, resets_at: now + 86_400_000 } };
    const profiles: any[] = [
      { name: "own", email: "max.viewer@example.dev", token: { expires_at: now + 1e9 }, usage },
      { name: "pool-mia.cole", email: MIA, pool_share_id: String(mine), token: { expires_at: now + 1e9 }, usage },
    ];
    if (nedShare) profiles.push({ name: "pool-ned.park", email: NED, pool_share_id: String(nedShare), token: { expires_at: now + 1e9 }, usage });
    const active = opts.active === "own" ? "max.viewer@example.dev" : MIA;
    await ctx.db.insert("devices", {
      user_id: w.max, device_id: "max-box", label: "Box", last_seen: now, provider_key_pubkey: "pk", cc_recovery_ask: true,
      cc_accounts: { active_email: active, active_since: now - 1000, profiles },
      cc_auto_switch_state: { last_decision: { kind: "propose", at: now, target_name: "pool-mia.cole", target_email: MIA, from_email: MIA, parked_count: 1 } },
    } as any);
    return { mine, nedShare };
  });
  return { ...w, ...ids };
}

const textOf = (x: unknown) => JSON.stringify(x);
// What a hider's share reads as: the sharer's name (here none, so Teammate) and a hash of the share's id.
const login = (share: unknown) => `Teammate (${shareTail(String(share))})`;
const prof = (share: unknown) => `pool-teammate-${shareTail(String(share))}`;

for (const hide of [false, true]) {
  describe(`a pooled login on the machine of the person who draws on it, Mia ${hide ? "hides" : "shows"} her address`, () => {
    test("the account list names the copy by her name, in the profile, the active account and the decision", async () => {
      const w = await world(hide);
      const answer: any = await w.as(w.max).query((api as any).accountSwitch.listAccountProfiles, {});
      const device = answer.devices.find((d: any) => d.device_id === "max-box");
      const copy = device.profiles.find((p: any) => p.pool_share_id);
      if (hide) {
        expect(textOf(answer)).not.toMatch(/mia\.cole/i);
        // one label per account, the same in each place, so the list still lines up
        expect(copy.email).toBe(login(w.mine));
        expect(device.active_email).toBe(copy.email);
        expect(device.auto_switch_state.last_decision.target_email).toBe(copy.email);
        expect(copy.name).toBe(prof(w.mine));
        expect(device.auto_switch_state.last_decision.target_name).toBe(copy.name);
      } else {
        expect(copy.email).toBe(MIA);
        expect(copy.name).toBe("pool-mia.cole");
        expect(device.active_email).toBe(MIA);
      }
      expect(device.profiles.find((p: any) => p.name === "own").email).toBe("max.viewer@example.dev");
    });

    test("the team machine list gives the account the box runs on as her name", async () => {
      const w = await world(hide);
      const hosts: any[] = await w.as(w.max).query(api.teamHosts.list, {});
      const me = hosts[0].members.find((m: any) => String(m.user_id) === String(w.max));
      expect(me.claude_email).toBe(hide ? login(w.mine) : MIA);
      expect(textOf(hosts)).toEqual(hide ? expect.not.stringMatching(/mia\.cole/i) : expect.anything());
    });

    test("the trial quota names the copy by her name to the person who turned the trial on", async () => {
      const w = await world(hide);
      const [quota]: any[] = await w.t.run(async (ctx) => {
        const project = await ctx.db.insert("projects", { title: "Trial", workspace: `team:${w.team}`, line_trial: { since: 1, by: w.max } } as any);
        return trialQuota(ctx as any, (await ctx.db.get(project)) as any, ["max-box"], ["claude"], Date.now(), w.max as any);
      });
      expect(quota.account).toBe(hide ? prof(w.mine) : "pool-mia.cole");
    });

    test("the ask-first notice stores no address and no profile name of hers", async () => {
      const w = await world(hide, { active: "own" });
      await w.t.run(async (ctx) => {
        const now = Date.now();
        const dev: any = await ctx.db.query("devices").first();
        const own = dev.cc_accounts.profiles[0];
        own.usage = { fetched_at: now - 1000, session: { percent: 100, resets_at: now + 3_600_000 }, weekly_scoped: { percent: 100, resets_at: now + 86_400_000, label: "Fable" } };
        await ctx.db.patch(dev._id, { cc_accounts: dev.cc_accounts, cc_auto_switch: false, cc_auto_continue: true, cc_auto_switch_state: {} } as any);
        await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s1", agent_type: "claude_code", owner_device_id: "max-box", pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 30000, started_at: now - 100000, updated_at: now - 30000, message_count: 1, is_private: false, status: "active" } as any);
      });
      await w.t.mutation((internal as any).accountSwitch.autoSwitchCheck, { user_id: w.max });
      const notes: string[] = await w.t.run(async (ctx) => (await ctx.db.query("notifications").collect()).map((n: any) => `${n.title ?? ""} ${n.message ?? ""}`));
      expect(notes.some((n) => /Switch to/.test(n))).toBe(true);
      const joined = notes.join("\n");
      if (hide) expect(joined).not.toMatch(/mia\.cole/i);
      else expect(joined).toMatch(/mia\.cole/i);
    });

    test("a sign-in again answers with her name, and the switch sent back by that name reaches the real copy", async () => {
      const w = await world(hide);
      const flow: any = await w.as(w.max).mutation(api.accountSwitch.requestLoginFlow, { device_id: "max-box" });
      expect(flow.email).toBe(hide ? login(w.mine) : MIA);
      const sent: any = await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { email: hide ? login(w.mine) : MIA, device_id: "max-box", continue_blocked: false }).catch((e: any) => ({ error: String(e) }));
      const stored = await w.t.run(async (ctx) => JSON.stringify((await ctx.db.query("daemon_commands").collect()).map((c: any) => c.args)));
      expect(sent.error ?? "").not.toMatch(/saved/);
      expect(stored).toMatch(/mia\.cole/i); // the daemon is told the real login
    });
  });
}

describe("two sharers who hide, both unnamed", () => {
  test("their copies stay tellable apart, the same in the list and in the profile names", async () => {
    const w = await world(true, { second: true });
    const answer: any = await w.as(w.max).query((api as any).accountSwitch.listAccountProfiles, {});
    const pooled = answer.devices.find((d: any) => d.device_id === "max-box").profiles.filter((p: any) => p.pool_share_id);
    expect(new Set(pooled.map((p: any) => p.email)).size).toBe(2);
    expect(new Set(pooled.map((p: any) => p.name)).size).toBe(2);
    expect(textOf(answer)).not.toMatch(/mia\.cole|ned\.park/i);
    const real: string[] = await w.t.run(async (ctx) => {
      const masks = await poolMasks(ctx as any, w.max as any);
      return pooled.map((p: any) => masks.unEmail(p.email));
    });
    expect(real.sort()).toEqual([MIA, NED].sort());
  });
});

describe("the account a review ran under", () => {
  test("goes to the person whose machine ran it, and everyone else reads the machine", async () => {
    const w = await hideWorld(true);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("devices", { user_id: w.mia, device_id: "mia-mac", last_seen: Date.now(), cc_accounts: { active_email: MIA, profiles: [{ name: "mia.cole", email: MIA, token: { expires_at: Date.now() + 1e9 } }] } } as any);
      await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", last_seen: Date.now() } as any);
    });
    const run = { account: MIA, claim_device: "mia-mac" };
    const [own, other, nobody] = await w.t.run(async (ctx) => [
      (await accountOfRunFor(ctx as any, w.mia as any))(run),
      (await accountOfRunFor(ctx as any, w.max as any))(run),
      (await accountOfRunFor(ctx as any, null))(run),
    ]);
    expect(own).toBe(MIA);
    expect(other).toBe("the mia-mac account");
    expect(nobody).toBe("the mia-mac account");
    expect((await w.t.run(async (ctx) => (await accountOfRunFor(ctx as any, w.max as any))({ claim_device: "max-box" })))).toBeNull();
  });
});

describe("the git identity on a team machine", () => {
  test("an account made after July 2017 commits under its id and login, which is what links the commit to it", async () => {
    const w = await hideWorld(true);
    await w.t.run(async (ctx) => { await ctx.db.patch(w.mia, { github_username: "miagh", github_id: "98765" } as any); });
    const mine: any = await w.as(w.mia).query((api as any).teamHosts.memberGitIdentity, {});
    expect(mine.email).toBe("98765+miagh@users.noreply.github.com");
    await w.t.run(async (ctx) => { await ctx.db.patch(w.mia, { github_id: undefined } as any); });
    expect((await w.as(w.mia).query((api as any).teamHosts.memberGitIdentity, {}) as any).email).toBe("miagh@users.noreply.github.com");
  });

  test("a person who hides gets her display name and the setup's fallback address, and only her own daemon is told the address to replace", async () => {
    const hidden = await hideWorld(true);
    const mine: any = await hidden.as(hidden.mia).query((api as any).teamHosts.memberGitIdentity, {});
    expect(mine).toEqual({ name: "Teammate", email: "codecast@local", replace_email: MIA });
    const shown = await hideWorld(false);
    const open: any = await shown.as(shown.mia).query((api as any).teamHosts.memberGitIdentity, {});
    expect(open.email).toBe(MIA);
    expect(open.replace_email).toBeUndefined();
  });

  test("once she shows it again, the address hiding wrote is the one her daemon replaces, so commits go out under hers", async () => {
    const w = await hideWorld(false);
    await w.t.run(async (ctx) => { await ctx.db.patch(w.mia, { github_username: "miagh", github_id: "98765" } as any); });
    const read = () => w.as(w.mia).query((api as any).teamHosts.memberGitIdentity, {}) as Promise<any>;
    // She never hid it: a noreply address in her git setup is one she chose, and it stays.
    expect(await read()).toEqual({ name: "miagh", email: MIA, replace_email: undefined });
    await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: false });
    expect((await read()).replace_email).toBeUndefined();
    await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
    expect((await read()).replace_email).toBe(MIA);
    await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: false });
    expect(await read()).toEqual({ name: "miagh", email: MIA, replace_email: "98765+miagh@users.noreply.github.com" });
  });
});
