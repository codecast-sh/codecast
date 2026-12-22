// #602 round 5. A pooled copy that left the machine, a daemon's answer, the pin a teammate resumes under, a team machine's
// sign-in reason, and a non-hider's account, each read as a viewer who may not read the sharer's login. Unknown means
// masked: a `pool-` name that no profile or share of the viewer's places, and a login that is neither theirs nor on a
// share they can read, read as removed.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { accountOfRunFor, ownerPinOverlay, poolMasks, REMOVED_PROFILE, REMOVED_SHARE, shareTail } from "./lib/poolLogins";

setDefaultTimeout(60_000);
const LEAK = /mia\.cole|mia\.colework/i;
const MAXE = "max.viewer@example.dev";
const login = (id: unknown, name = "Teammate") => `${name} (${shareTail(String(id))})`;
const prof = (id: unknown, name = "teammate") => `pool-${name}-${shareTail(String(id))}`;

type State = "shared" | "unshared" | "removed" | "copyGone";
/** Mia hides her address and shared her login. `state`: the share and the copy as they stand when the viewer reads. */
async function world(state: State = "shared", o: { sharerEmail?: string; copyName?: string } = {}) {
  const w = await hideWorld(true);
  const now = Date.now();
  const sharerEmail = o.sharerEmail ?? MIA;
  const copyName = o.copyName ?? "pool-mia.cole";
  const ids = await w.t.run(async (ctx: any) => {
    const share = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: sharerEmail, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 });
    const usage = { fetched_at: now - 1000, session: { percent: 10, resets_at: now + 3_600_000 }, weekly: { percent: 41, resets_at: now + 86_400_000 } };
    const own = { name: "own", email: MAXE, token: { expires_at: now + 1e9 }, usage };
    const copy = { name: copyName, email: sharerEmail, pool_share_id: String(share), token: { expires_at: now + 1e9 }, usage };
    const hasCopy = state === "shared" || state === "unshared";
    await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", label: "box", last_seen: now, provider_key_pubkey: "pk",
      cc_accounts: { active_email: hasCopy ? sharerEmail : MAXE, active_since: now - 1000, profiles: hasCopy ? [own, copy] : [own] },
      cc_auto_switch_state: {
        last_action: `switch:${copyName}`, last_action_at: now,
        last_decision: { kind: "propose", at: now, target_name: copyName, target_email: sharerEmail, from_email: sharerEmail, parked_count: 1 },
      } } as any);
    if (hasCopy) await ctx.db.insert("account_pool_copies", { share_id: share, user_id: w.max, device_id: "max-box", sealed: { provider: "claude", epk: "e", iv: "i", ct: "c" }, token_stored_at: now, pubkey: "pk", sealed_at: 1 } as any);
    if (state === "unshared" || state === "removed") await ctx.db.delete(share);
    return { share };
  });
  return { ...w, ...ids };
}
const masksOf = (w: any) => w.t.run(async (c: any) => {
  const m = await poolMasks(c, w.max);
  return {
    account: (s: string) => m.account(s), text: (s: string) => m.text(s), decision: (d: any) => m.decision(d), pin: (p: any) => m.pin(p), name: (s: string) => m.name(s), recorded: (s: string) => m.recorded(s),
  };
}).then(() => null);
const read = <T>(w: any, f: (m: Awaited<ReturnType<typeof poolMasks>>) => T): Promise<T> => w.t.run(async (c: any) => f(await poolMasks(c, w.max)));

describe("a pooled copy that left the machine", () => {
  for (const state of ["unshared", "removed"] as const) {
    test(`${state}: stored actions, pins, reviews and decisions name nobody`, async () => {
      const w = await world(state);
      const out = await read(w, (m) => ({
        account: m.account("pool-mia.cole"),
        action: m.text("switch:pool-mia.cole"),
        pin: m.pin({ profile: "pool-mia.cole", tried: [{ profile: "pool-mia.cole", at: 1 }, { profile: "pool-mia.cole-2", at: 2 }] }),
        decision: m.decision({ target_email: MIA, target_name: "pool-mia.cole", from_email: MIA.toUpperCase() }),
        free: m.text(`could not use ${MIA}: pool-mia.cole is spent`),
      }));
      expect(JSON.stringify(out)).not.toMatch(LEAK);
      expect(out.decision).toMatchObject({ target_email: expect.stringContaining(REMOVED_SHARE), target_name: REMOVED_PROFILE === "pool-removed" ? expect.any(String) : "" });
    });
    test(`${state}: the account list, the review and the pin the owner reads carry no address`, async () => {
      const w = await world(state);
      const a: any = await w.as(w.max).query((api as any).accountSwitch.listAccountProfiles, {});
      expect(JSON.stringify(a)).not.toMatch(LEAK);
      const review = await w.t.run(async (c: any) => (await accountOfRunFor(c, w.max as any))({ account: "pool-mia.cole", claim_device: "max-box" }));
      expect(String(review)).not.toMatch(LEAK);
      const o: any = await w.t.run(async (c: any) => ownerPinOverlay(c, { user_id: w.max, cc_account: "pool-mia.cole", cc_account_model_pin: { profile: "pool-mia.cole", tried: [{ profile: "pool-mia.cole", at: 1 }] } }, w.max));
      expect(JSON.stringify(o)).not.toMatch(LEAK);
    });
  }

  test("the share alive and the copy gone: the pin reads as the label", async () => {
    const w = await world("copyGone");
    const o: any = await w.t.run(async (c: any) => ownerPinOverlay(c, { user_id: w.max, cc_account: "pool-mia.cole", cc_account_model_pin: { profile: "pool-mia.cole", tried: [{ profile: "pool-mia.cole-2", at: 1 }] } }, w.max));
    expect(o.cc_account).toBe(prof(w.share));
    expect(o.cc_account_model_pin.profile).toBe(prof(w.share));
    expect(JSON.stringify(o)).not.toMatch(LEAK);
    expect((await read(w, (m) => m.text("switch:pool-mia.cole")))).toBe(`switch:${prof(w.share)}`);
  });

  test("a login with a + tag or a long local part is no longer readable once the copy is gone", async () => {
    for (const [email, copy] of [["mia.cole+work@example.dev", "pool-mia.colework"], [`${"mia.cole.".repeat(6)}x@example.dev`, `pool-${"mia.cole.".repeat(6)}x`.slice(0, 41)]] as const) {
      const w = await world("removed", { sharerEmail: email, copyName: copy });
      const out = await read(w, (m) => [m.account(copy), m.text(`switch:${copy} ${email}`), m.decision({ target_email: email, target_name: copy })]);
      expect(JSON.stringify(out)).not.toMatch(/mia\.cole/i);
    }
  });

  test("a copy of a share the viewer can read, and the viewer's own profiles, read as they are", async () => {
    const w = await hideWorld(false);
    const now = Date.now();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.mia, { name: "Mia" });
      const share = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: MIA, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 });
      await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", label: "box", last_seen: now, cc_accounts: { active_email: MAXE, profiles: [
        { name: "own", email: MAXE, token: { expires_at: now + 1e9 } },
        { name: "pool-mia.cole", email: MIA, pool_share_id: String(share), token: { expires_at: now + 1e9 } },
      ] } } as any);
    });
    const out = await read(w, (m) => [m.account("pool-mia.cole"), m.account("own"), m.account(MIA), m.text(`switch:pool-mia.cole ${MIA} ${MAXE}`), m.decision({ target_email: MIA, target_name: "pool-mia.cole", from_email: MAXE })]);
    expect(out).toEqual(["pool-mia.cole", "own", MIA, `switch:pool-mia.cole ${MIA} ${MAXE}`, { target_email: MIA, target_name: "pool-mia.cole", from_email: MAXE }]);
  });
});

describe("a daemon's answer", () => {
  const command = (w: any, over: any = {}) => w.t.run((c: any) => c.db.insert("daemon_commands", {
    user_id: w.max, command: "switch_account", request_id: "req-1", args: JSON.stringify({ conversation_id: "x" }), created_at: Date.now(), executed_at: Date.now(),
    result: JSON.stringify({ removed: "pool-mia.cole", login: MIA }), error: `could not remove pool-mia.cole (${MIA})`, ...over,
  }));
  for (const state of ["shared", "unshared", "removed"] as const) {
    test(`${state}: the result and the error read as labels, on every read of a command`, async () => {
      const w = await world(state);
      const id = await command(w);
      const rows: any[] = await w.as(w.max).query(api.sessionCommands.results, { request_ids: ["req-1"] });
      expect(rows.length).toBe(1);
      expect(JSON.stringify(rows)).not.toMatch(LEAK);
      const got: any = await w.as(w.max).query(api.users.getCommandResult, { command_id: id });
      expect(JSON.stringify(got)).not.toMatch(LEAK);
      expect(got.result).toBeTruthy();
      expect(got.error).toBeTruthy();
      const byId: any[] = await w.as(w.max).query(api.sessionCommands.results, { command_ids: [id] });
      expect(JSON.stringify(byId)).not.toMatch(LEAK);
    });
  }
  test("a restart's progress and a quiesce's status read as labels too", async () => {
    const w = await world("shared");
    const conv = await w.t.run((c: any) => c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s-q", short_id: "qsess", started_at: 1, updated_at: 1, message_count: 1, is_private: false, team_visibility: "full", status: "active" } as any));
    const id = await command(w, { command: "kill_session", args: JSON.stringify({ conversation_id: String(conv) }) });
    const progress: any[] = await w.as(w.max).query(api.sessionCommands.forConversation, { conversation_id: String(conv) });
    expect(progress.length).toBe(1);
    expect(JSON.stringify(progress)).not.toMatch(LEAK);
    const old: any[] = await w.as(w.max).query(api.conversations.getRestartProgress, { conversation_id: String(conv) });
    expect(old.length).toBe(1);
    expect(JSON.stringify(old)).not.toMatch(LEAK);
    const status: any = await w.as(w.max).query(api.sessionMigrations.commandStatus, { command_id: id });
    expect(JSON.stringify(status)).not.toMatch(LEAK);
    expect(status.error).toContain("could not remove");
  });
  test("an answer with nothing pooled in it costs no read and comes back as it was", async () => {
    const w = await world("shared");
    const id = await command(w, { result: JSON.stringify({ ok: true }), error: "device offline" });
    const got: any = await w.as(w.max).query(api.users.getCommandResult, { command_id: id });
    expect(got.result).toBe(JSON.stringify({ ok: true }));
    expect(got.error).toBe("device offline");
  });
});

describe("the pin a teammate resumes under", () => {
  test("is the runner's alone", async () => {
    const w = await world("shared");
    const conv = await w.t.run((c: any) => c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s-pin", short_id: "pinsess", started_at: 1, updated_at: 1, message_count: 1, is_private: false, team_visibility: "full", status: "active", cc_account: "pool-mia.cole" } as any));
    const asRunner: any = await w.as(w.max).mutation(api.accountSwitch.pinForResume, { conversation_id: conv, device_id: "max-box" });
    expect(asRunner.cc_account).toBe("pool-mia.cole");
    const asMate: any = await w.as(w.ada).mutation(api.accountSwitch.pinForResume, { conversation_id: conv, device_id: "ada-box" });
    expect(asMate).toEqual({ cc_account: null, cc_account_auto: false });
    expect(JSON.stringify(asMate)).not.toMatch(LEAK);
    expect((await w.t.run((c: any) => c.db.get(conv))).cc_account).toBe("pool-mia.cole");
  });
});

describe("a team machine's sign-in", () => {
  test("a reason that quotes the copy reads as the label, and none of it as removed text", async () => {
    for (const state of ["shared", "removed"] as const) {
      const w = await world(state);
      await w.t.run(async (c: any) => {
        const host = await c.db.insert("team_hosts", { team_id: w.team, name: "Box", host_key: "hk", admin_user_id: w.ada, admin_device_id: "ada-box", admin_linux_user: "ada", platform: "linux", created_at: 1 });
        await c.db.insert("team_host_members", { host_id: host, user_id: w.max, linux_user: "max", device_id: "max-box", status: "ready", requested_at: 1 });
        const dev = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
        await c.db.patch(dev._id, { cc_login_flow: { status: "failed", url: "https://x.example.dev/login", started_at: Date.now(), reason: `no room on pool-mia.cole (${MIA})` } });
      });
      const rows: any[] = await w.as(w.max).query(api.teamHosts.list, {});
      expect(JSON.stringify(rows)).not.toMatch(LEAK);
      expect(JSON.stringify(rows)).toContain("no room on");
    }
  });
});

describe("a person who shows their address", () => {
  test("keeps their real profile name when a hider's name is a prefix of it", async () => {
    const w = await hideWorld(true);
    const now = Date.now();
    const out = await w.t.run(async (ctx: any) => {
      const rossi = await ctx.db.insert("users", { name: "Mia Rossi", email: "mia.r@example.dev" } as any);
      await ctx.db.insert("team_memberships", { user_id: rossi, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
      const hid = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: "mia@example.dev", holder_device_id: "m", team_id: w.team, shared_at: 1 });
      const shown = await ctx.db.insert("account_shares", { user_id: rossi, provider: "claude", email: "mia.r@example.dev", holder_device_id: "r", team_id: w.team, shared_at: 2 });
      await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", label: "b", last_seen: now, cc_accounts: { active_email: MAXE, profiles: [
        { name: "pool-mia", email: "mia@example.dev", pool_share_id: String(hid), token: { expires_at: now + 1e9 } },
        { name: "pool-mia.r", email: "mia.r@example.dev", pool_share_id: String(shown), token: { expires_at: now + 1e9 } },
      ] } } as any);
      const m = await poolMasks(ctx, w.max);
      return { hid: String(hid), a: m.account("pool-mia"), b: m.account("pool-mia.r"), text: m.text("switch:pool-mia.r, then pool-mia"), pin: m.pin({ profile: "pool-mia.r" }), login: m.account("mia.r@example.dev"), name: m.name("pool-mia.r", "max-box") };
    });
    expect(out.b).toBe("pool-mia.r");
    expect(out.name).toBe("pool-mia.r");
    expect(out.login).toBe("mia.r@example.dev");
    expect(out.pin).toEqual({ profile: "pool-mia.r" });
    expect(out.text).toBe(`switch:pool-mia.r, then ${out.a}`);
    expect(out.a).toBe(prof(out.hid));
  });

  test("a copy the daemon numbered still reads as its label", async () => {
    const w = await world("shared");
    expect(await read(w, (m) => m.text("pool-mia.cole-2 and pool-mia.cole"))).toBe(`${prof(w.share)}-2 and ${prof(w.share)}`);
  });
});

describe("the Slack people of a team", () => {
  const install = (w: any) => w.t.run(async (ctx: any) => {
    await ctx.db.insert("slack_installations", { workspace_id: "W1", bot_user_id: "B1", bot_token: "t", team_id: w.team, installed_by_user_id: w.ada, created_at: 1, updated_at: 1 } as any);
  });
  const row = (w: any, slack_user_id: string, email: string, more: object = {}) =>
    w.t.run((ctx: any) => ctx.db.insert("slack_users", { workspace_id: "W1", slack_user_id, name: slack_user_id, email, fetched_at: 1, ...more } as any));

  test("a person who is not linked and holds a hider's alternate address, or her primary in another case, shows no address to a teammate", async () => {
    const w = await hideWorld(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.mia, { email: "Mia.Cole@Example.dev", alternate_emails: ["mia.alt@example.dev"] }));
    await install(w);
    await row(w, "UALT", "MIA.ALT@example.dev");
    await row(w, "UCASE", "mia.cole@example.dev");
    await row(w, "UOTHER", "someone.else@example.dev");
    const people = (await w.as(w.max).query(api.slackSync.listSlackPeople, { team_id: w.team }) as any).people;
    expect(Object.fromEntries(people.map((p: any) => [p.slack_user_id, p.email]))).toEqual({ UALT: null, UCASE: null, UOTHER: "someone.else@example.dev" });
    const mine = (await w.as(w.mia).query(api.slackSync.listSlackPeople, { team_id: w.team }) as any).people;
    expect(Object.fromEntries(mine.map((p: any) => [p.slack_user_id, p.email]))).toEqual({ UALT: "MIA.ALT@example.dev", UCASE: "mia.cole@example.dev", UOTHER: "someone.else@example.dev" });
  });

  test("a Slack person with a hider's alternate address answers to no handle made of its local part", async () => {
    const { slackPersonForHandle } = await import("./lib/mentionResolve");
    const { teamRoster } = await import("./lib/mentionResolve");
    const w = await hideWorld(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.mia, { alternate_emails: ["miaalt@example.dev"] }));
    await row(w, "UALT", "miaalt@example.dev", { name: "Pat" });
    const [withRoster, without] = await w.t.run(async (ctx: any) => [await slackPersonForHandle(ctx, "W1", "miaalt", await teamRoster(ctx, w.team)), await slackPersonForHandle(ctx, "W1", "miaalt")]);
    expect(withRoster).toBeNull();
    expect(without?.slack_user_id).toBe("UALT"); // what the handle confirmed before the roster was asked
  });

  test("claims a person by an address the account proved, in any case, and by one only a teammate holds", async () => {
    const w = await hideWorld(false);
    await w.t.run((ctx: any) => ctx.db.patch(w.max, { email: "Max.Viewer@Example.dev", alternate_emails: ["max.second@example.dev"], emailVerificationTime: 1 }));
    await install(w);
    await row(w, "UPRIMARY", "max.viewer@example.dev");
    await row(w, "UALT", "max.second@example.dev");
    await row(w, "UNOBODY", "nobody@example.dev");
    await w.t.mutation((await import("./_generated/api")).internal.slackSync.claimSlackPeopleByEmail, { user_id: w.max, email: "max.viewer@example.dev" });
    await w.t.mutation((await import("./_generated/api")).internal.slackSync.claimSlackPeopleByEmail, { user_id: w.max, email: "max.second@example.dev" });
    const rows: any[] = await w.t.run((ctx: any) => ctx.db.query("slack_users").collect());
    expect(Object.fromEntries(rows.map((r) => [r.slack_user_id, r.codecast_user_id ? "max" : null]))).toEqual({ UPRIMARY: "max", UALT: "max", UNOBODY: null });
  });
});

describe("a sign-in or a token a person starts on a pooled copy", () => {
  const onDevice = (w: any, patch: object) => w.t.run(async (c: any) => {
    const dev = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
    await c.db.patch(dev._id, patch);
  });
  test("a flow already pending answers with the copy's label, whatever the daemon stored", async () => {
    const w = await world("shared");
    await onDevice(w, { cc_login_flow: { status: "pending", email: MIA, started_at: Date.now() }, cc_mint_flow: { status: "pending", profile: "pool-mia.cole", email: MIA, started_at: Date.now() } });
    const login: any = await w.as(w.max).mutation(api.accountSwitch.requestLoginFlow, { device_id: "max-box" });
    expect(login.already_pending).toBe(true);
    expect(JSON.stringify(login)).not.toMatch(LEAK);
    expect(login.email).toBeTruthy();
    const mint: any = await w.as(w.max).mutation(api.accountSwitch.requestMintToken, { device_id: "max-box", profile: prof(w.share) });
    expect(mint.already_pending).toBe(true);
    expect(JSON.stringify(mint)).not.toMatch(LEAK);
    expect(mint.profile).toBe(prof(w.share));
  });
  test("a mint that starts answers with the label, and the daemon is sent the real profile", async () => {
    const w = await world("shared");
    const mint: any = await w.as(w.max).mutation(api.accountSwitch.requestMintToken, { device_id: "max-box", profile: prof(w.share) });
    expect(JSON.stringify(mint)).not.toMatch(LEAK);
    expect(mint.email).toBeTruthy();
    const cmd: any = await w.t.run((c: any) => c.db.get(mint.command_id));
    expect(JSON.parse(cmd.args).mint).toBe("pool-mia.cole");
  });
});

describe("the rules a label stands on", () => {
  /** Mia hides `mia@example.dev` (copy `pool-mia`), Zed shows `mia@other.dev` (copy `pool-mia-2`, the name the daemon gave it
   *  because `pool-mia` was taken), and a teammate who shows `zmia@example.dev` shares too. */
  const crowd = async () => {
    const w = await hideWorld(true);
    const now = Date.now();
    return w.t.run(async (ctx: any) => {
      const mk = async (name: string, email: string) => {
        const id = await ctx.db.insert("users", { name, email } as any);
        await ctx.db.insert("team_memberships", { user_id: id, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
        return id;
      };
      const [zed, zee] = [await mk("Zed", "mia@other.dev"), await mk("Zee", "zmia@example.dev")];
      const share = (user: any, email: string, n: number) => ctx.db.insert("account_shares", { user_id: user, provider: "claude", email, holder_device_id: "h", team_id: w.team, shared_at: n });
      const [hid, shown, zshown] = [await share(w.mia, "mia@example.dev", 1), await share(zed, "mia@other.dev", 2), await share(zee, "zmia@example.dev", 3)];
      const profile = (name: string, email: string, id: unknown) => ({ name, email, pool_share_id: String(id), token: { expires_at: now + 1e9 } });
      await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", label: "b", last_seen: now, cc_accounts: { active_email: MAXE, profiles: [
        profile("pool-mia", "mia@example.dev", hid), profile("pool-mia-2", "mia@other.dev", shown), profile("pool-zmia", "zmia@example.dev", zshown),
      ] } } as any);
      const m = await poolMasks(ctx, w.max);
      return {
        hidden: m.account("pool-mia"), numbered: m.account("pool-mia-2"), text: m.text("switch:pool-mia-2 after pool-mia"), pin: m.pin({ profile: "pool-mia-2" }),
        zmia: m.text("zmia@example.dev and pool-zmia"), login: m.account("mia@other.dev"), hiddenLogin: m.account("mia@example.dev"),
      };
    });
  };
  test("a real copy the daemon numbered keeps its name, and the hider's own copy still reads as its label", async () => {
    const out = await crowd();
    expect(out.hidden).not.toBe("pool-mia");
    expect(out.hidden).toMatch(/^pool-teammate-/);
    expect(out.numbered).toBe("pool-mia-2");
    expect(out.pin).toEqual({ profile: "pool-mia-2" });
    expect(out.text).toBe(`switch:pool-mia-2 after ${out.hidden}`);
    expect(out.login).toBe("mia@other.dev");
  });
  test("a login or a name that only ends like a hider's is not swapped inside", async () => {
    const out = await crowd();
    expect(out.zmia).toBe("zmia@example.dev and pool-zmia");
    expect(out.hiddenLogin).not.toBe("mia@example.dev");
  });
  test("the pin a session names is read as its owner's alone", async () => {
    const w = await world("copyGone");
    const conv = { user_id: w.max, cc_account: "pool-mia.cole", cc_account_model_pin: { profile: "pool-mia.cole" } };
    const [owner, other] = await w.t.run(async (c: any) => [await ownerPinOverlay(c, conv, w.max), await ownerPinOverlay(c, conv, w.ada)]);
    expect(owner).toMatchObject({ cc_account: prof(w.share) });
    expect(other).toEqual({});
  });
});

describe("a label the person was shown reaches the machine as the real profile", () => {
  test("a session started on the label, and the label the server hands the daemon for a copy", async () => {
    const w = await world("shared");
    await w.t.run(async (c: any) => {
      const dev = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
      await c.db.patch(dev._id, { local_project_roots: ["/work/app"], platform: "darwin" });
    });
    await w.as(w.max).mutation(api.dispatch.dispatch, { action: "createSession", args: [{ session_id: "stub-1", agent_type: "claude_code", project_path: "/work/app", git_root: "/work/app", target_device_id: "max-box", cc_account: prof(w.share) }] });
    const starts = await w.t.run(async (c: any) => (await c.db.query("daemon_commands").collect()).filter((x: any) => x.command === "start_session").map((x: any) => JSON.parse(x.args)));
    expect(starts.map((a: any) => a.cc_account)).toEqual(["pool-mia.cole"]);
    expect(JSON.stringify(starts)).not.toMatch(new RegExp(prof(w.share)));
  });
  test("a spawn from the command line takes the label, and the machine is sent the real profile", async () => {
    const w = await world("shared");
    await w.t.run(async (c: any) => {
      const dev = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
      await c.db.patch(dev._id, { local_project_roots: ["/work/app"], platform: "darwin" });
    });
    await w.as(w.max).mutation(api.spawn.createSessionFromCli, { prompt: "x", agent_type: "claude_code", project_path: "/work/app", device: "max-box", cc_account: prof(w.share) } as any);
    const starts = await w.t.run(async (c: any) => (await c.db.query("daemon_commands").collect()).filter((x: any) => x.command === "start_session").map((x: any) => JSON.parse(x.args)));
    expect(starts.map((a: any) => a.cc_account)).toEqual(["pool-mia.cole"]);
  });
  test("the daemon is told which copies hide their login and the label the web shows", async () => {
    const w = await world("shared");
    const answer: any = await w.as(w.max).query(api.accountPool.poolForDevice, { device_id: "max-box" });
    const copy = answer.copies.find((c: any) => String(c.share_id) === String(w.share));
    expect(copy).toMatchObject({ hidden: true, label: prof(w.share) });
    const open = await hideWorld(false);
    const share = await open.t.run((c: any) => c.db.insert("account_shares", { user_id: open.mia, provider: "claude", email: MIA, holder_device_id: "m", team_id: open.team, shared_at: 1 }));
    await open.t.run((c: any) => c.db.insert("devices", { user_id: open.max, device_id: "max-box", label: "b", last_seen: Date.now(), provider_key_pubkey: "pk", cc_accounts: { active_email: MAXE, profiles: [] } }));
    await open.t.run((c: any) => c.db.insert("account_pool_copies", { share_id: share, user_id: open.max, device_id: "max-box", sealed: { provider: "claude", epk: "e", iv: "i", ct: "c" }, token_stored_at: Date.now(), pubkey: "pk", sealed_at: 1 } as any));
    const shown: any = await open.as(open.max).query(api.accountPool.poolForDevice, { device_id: "max-box" });
    expect(shown.copies[0]).toMatchObject({ hidden: false, email: MIA });
  });
});

describe("a label on a session a cloud host places", () => {
  test("the host is sent the real profile", async () => {
    const w = await world("shared");
    await w.t.run(async (c: any) => {
      const dev = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
      await c.db.patch(dev._id, { local_project_roots: ["/work/app"], platform: "darwin" });
      const copy = { name: "pool-mia.cole", email: MIA, pool_share_id: String(w.share), token: { expires_at: Date.now() + 1e9 } };
      await c.db.insert("devices", { user_id: w.max, device_id: "cloud-box", label: "cloud", platform: "linux", is_remote: true, last_seen: Date.now(), provider_key_pubkey: "pk2", cc_accounts: { active_email: MAXE, profiles: [copy] } } as any);
      await c.db.insert("account_pool_copies", { share_id: w.share, user_id: w.max, device_id: "cloud-box", sealed: { provider: "claude", epk: "e", iv: "i", ct: "c" }, token_stored_at: Date.now(), pubkey: "pk2", sealed_at: 1 } as any);
    });
    const id: any = await w.as(w.max).mutation(api.dispatch.dispatch, { action: "createSession", args: [{ session_id: "stub-c", agent_type: "claude_code", project_path: "/work/app", git_root: "/work/app", target_device_id: "max-box", cloud_device_id: "cloud-box", cc_account: prof(w.share) }] });
    await w.as(w.max).mutation(api.cloud.placeConversation, { conversation_id: id, device_id: "cloud-box", project_path: "/work/app", start: true, cc_account: prof(w.share) });
    const starts = await w.t.run(async (c: any) => (await c.db.query("daemon_commands").collect()).filter((x: any) => x.command === "start_session").map((x: any) => JSON.parse(x.args)));
    expect(starts.map((a: any) => a.cc_account)).toEqual(["pool-mia.cole"]);
  });
});
