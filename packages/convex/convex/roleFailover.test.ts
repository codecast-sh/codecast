// A standing session fails over on its own when its host goes quiet with work
// waiting (ct-93807). The incident: a role's standing session ran on a
// teammate's Mac, the Mac went quiet, four wakes sat undelivered until a
// person ran `cast role move` by hand.
//
//   moves       quiet past the threshold with a queued wake: the session moves
//               to the owner's cloud host, the wake goes with it, the owner
//               gets one line naming from, to, why and the billing change
//   recovers    a host back inside the threshold does not move
//   no host     nothing always-on: nothing moves, one line to the owner, once
//   nothing     a quiet host with nothing queued stays put
//   slow        a host that is up and only freezing keeps its session, says
//               nothing to the owner, and is still no destination
//   pause       one hour between two moves, also after a move back by hand
//   move back   always as the caller: refused onto a teammate's unshared
//               machine (naming who can) and onto a host still offline;
//               otherwise one action returns it and clears the line
// Run: bun test convex/roleFailover.test.ts
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { parseMachineSwitchNotice } from "@codecast/shared/contracts";
import { hasSessionFolder } from "./lib/readerMachine";
import { ROLE_FAILOVER_COOLDOWN_MS, ROLE_FAILOVER_QUIET_MS, hostTrouble, pickFailoverHost } from "./roleFailover";
import { performReparentSessionToDevice } from "./devices";
import { LOOP_FREEZE_ALERT_MS } from "./daemonLogs";
import { moveBackRefusal, roleFailoverLine, roleHostUpdateState, roleMoveBackState } from "@codecast/shared/contracts/roleFailover";

const MIN = 60_000;

// The modules these paths reach; the move schedules a few side effects that
// tolerate missing handlers in convex-test.
const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./orgRoles.ts": () => import("./orgRoles"),
  "./orgChanges.ts": () => import("./orgChanges"),
  "./roleFailover.ts": () => import("./roleFailover"),
  "./notificationRouter.ts": () => import("./notificationRouter"),
  "./notifications.ts": () => import("./notifications"),
};

async function world(opts: { macQuietMs: number; cloudHost?: boolean; queued?: boolean }) {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const seed = await t.run(async (ctx) => {
    const ashot = await ctx.db.insert("users", { name: "Ashot" });
    const jason = await ctx.db.insert("users", { name: "Jason" });
    const team = await ctx.db.insert("teams", { name: "Union", features: { org: true }, invite_code: "union-failover", created_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: ashot, role: "admin", joined_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: jason, role: "member", joined_at: now });
    await ctx.db.insert("devices", { user_id: jason, device_id: "jason-mac", label: "Jason's MacBook", platform: "darwin", last_seen: now - opts.macQuietMs });
    if (opts.cloudHost !== false) {
      await ctx.db.insert("devices", { user_id: ashot, device_id: "cloud-1", label: "cloud-1", platform: "linux", is_remote: true, last_seen: now - 10_000 });
    }
    // Ashot's own laptop, also quiet: not always-on, never a destination.
    await ctx.db.insert("devices", { user_id: ashot, device_id: "ashot-mac", label: "Ashot's MacBook", platform: "darwin", last_seen: now - 10_000 });
    return { ashot, jason, team };
  });
  const asAshot = t.withIdentity({ subject: `${seed.ashot}|test` });
  const role = await asAshot.mutation(anyApi.orgRoles.create, { name: "Agent Quality", handle: "agent-quality", team_id: seed.team, provision: false });
  const conv = await t.run(async (ctx) => {
    const bot = await ctx.db.insert("users", { name: "Agent Quality", is_bot: true });
    const conv = await ctx.db.insert("conversations", {
      user_id: seed.jason, owner_user_id: seed.ashot, team_id: seed.team, agent_type: "claude_code", session_id: "sess-aq",
      started_at: now - 3_600_000, updated_at: now - 3_600_000, message_count: 10, is_private: false, status: "active",
      owner_device_id: "jason-mac", project_path: "/Users/jason/src/union", short_id: "jx73kh0",
    } as any);
    const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: seed.team, bot_user_id: bot, host_user_id: seed.ashot, conversation_id: conv, name: "Agent Quality", status: "active", org_role_id: role._id, created_at: now });
    await ctx.db.patch(role._id, { anchor_id: anchor });
    await ctx.db.patch(conv, { standing_role_id: role._id, anchor_id: anchor } as any);
    if (opts.queued !== false) {
      await ctx.db.insert("pending_messages", { conversation_id: conv, from_user_id: seed.ashot, owner_user_id: seed.jason, content: "wake: check the area", status: "pending", origin: "scheduler", created_at: now - 30 * MIN, retry_count: 0 } as any);
    }
    return conv;
  });
  return { t, now, seed, role, conv, asAshot };
}

const sweep = (t: any, now: number) => t.action(anyApi.roleFailover.sweep, { now });
const notices = (t: any, userId: any) => t.run(async (ctx: any) => (await ctx.db.query("notifications").collect()).filter((n: any) => n.type === "role_moved" && String(n.recipient_user_id) === String(userId)));

test("a host quiet past the threshold with a queued wake moves to the cloud host, and the wake goes with it", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  const out = await sweep(w.t, w.now);
  expect(out.outcomes).toEqual([expect.objectContaining({ handle: "agent-quality", reason: "offline", moved: true, to: "cloud-1" })]);

  const after = await w.t.run(async (ctx: any) => ({
    conv: await ctx.db.get(w.conv),
    role: await ctx.db.get(w.role._id),
    wakes: await ctx.db.query("pending_messages").collect(),
    resume: (await ctx.db.query("daemon_commands").collect()).find((c: any) => c.command === "resume_session"),
  }));
  expect(after.conv.owner_device_id).toBe("cloud-1");
  expect(String(after.conv.user_id)).toBe(String(w.seed.ashot));
  // The wake is still waiting, now for the new runner's daemon on the new host.
  expect(after.wakes).toHaveLength(1);
  expect(after.wakes[0].status).toBe("pending");
  expect(String(after.wakes[0].owner_user_id)).toBe(String(w.seed.ashot));
  expect(after.resume).toMatchObject({ target_device_id: "cloud-1" });
  expect(String(after.resume.user_id)).toBe(String(w.seed.ashot));
  expect(after.role.failover).toMatchObject({ reason: "offline", from: { device_id: "jason-mac", label: "Jason's MacBook" }, to: { device_id: "cloud-1" }, cross_user: true });

  const lines = await notices(w.t, w.seed.ashot);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ entity_type: "org_role", entity_id: w.role.short_id });
  expect(lines[0].message).toBe("@agent-quality moved from Jason's MacBook to cloud-1: Jason's MacBook went offline for over 1 hour with work waiting. It now runs and bills under you.");

  // The next tick leaves it alone: it is on a healthy host.
  expect((await sweep(w.t, w.now + 5 * MIN)).outcomes).toEqual([]);
  expect(await notices(w.t, w.seed.ashot)).toHaveLength(1);
});

test("a host that recovers within the threshold does not move", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS - 2 * MIN });
  expect((await sweep(w.t, w.now)).outcomes).toEqual([]);
  const conv = await w.t.run((ctx: any) => ctx.db.get(w.conv));
  expect(conv.owner_device_id).toBe("jason-mac");
  expect(await notices(w.t, w.seed.ashot)).toHaveLength(0);
});

test("with no cloud host nothing moves, and the owner gets one line, once", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN, cloudHost: false });
  const out = await sweep(w.t, w.now);
  expect(out.outcomes).toEqual([expect.objectContaining({ reason: "offline", moved: false })]);
  const conv = await w.t.run((ctx: any) => ctx.db.get(w.conv));
  expect(conv.owner_device_id).toBe("jason-mac");
  const lines = await notices(w.t, w.seed.ashot);
  expect(lines).toHaveLength(1);
  expect(lines[0].message).toBe("@agent-quality is stuck: Jason's MacBook went offline for over 1 hour with work waiting, and no always-on machine can run it.");
  await sweep(w.t, w.now + 5 * MIN);
  expect(await notices(w.t, w.seed.ashot)).toHaveLength(1);
});

// Dec 24: @codecast-cmo, a template role pinned to a closed MacBook, had work
// waiting. The sweep picked a cloud host, the move refused, and the throw took
// the owner's line with it, every five minutes for three hours.
const pinToMac = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx: any) => {
  const project = await ctx.db.insert("projects", { user_id: w.seed.ashot, team_id: w.seed.team, title: "Marketing", status: "active", created_at: w.now, updated_at: w.now } as any);
  await ctx.db.insert("org_template_instances", {
    instance_key: "cmo", instance: "cmo", workspace: `team:${w.seed.team}`, template_id: "cmo", version: "1", digest: "d", project_id: project, role_id: w.role._id,
    host: { machine: "jason-mac", dir: "/Users/jason/src/union", device_id: "jason-mac" }, phase: "ready", update_policy: "manual", created_by: w.seed.ashot, created_at: w.now, updated_at: w.now,
  } as any);
});
const lackProfile = (w: Awaited<ReturnType<typeof world>>) => w.t.run((ctx: any) => ctx.db.patch(w.conv, { claude_profile: "work-profile" }));

for (const [why, hold] of [["pinned to its template's machine", pinToMac], ["on a profile the cloud host lacks", lackProfile]] as const) {
  test(`a role ${why} stays put, and the owner is told once`, async () => {
    const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
    await hold(w);
    expect((await sweep(w.t, w.now)).outcomes).toEqual([expect.objectContaining({ reason: "offline", moved: false })]);
    const after = await w.t.run(async (ctx: any) => ({ role: await ctx.db.get(w.role._id), conv: await ctx.db.get(w.conv) }));
    expect(after.conv.owner_device_id).toBe("jason-mac");
    expect(after.role.failover).toMatchObject({ from: { device_id: "jason-mac" } });
    expect(after.role.failover.to).toBeUndefined();
    const lines = await notices(w.t, w.seed.ashot);
    expect(lines.map((n: any) => n.message)).toEqual(["@agent-quality is stuck: Jason's MacBook went offline for over 1 hour with work waiting, and no always-on machine can run it."]);
    expect((await sweep(w.t, w.now + 5 * MIN)).outcomes).toEqual([]);
    expect(await notices(w.t, w.seed.ashot)).toHaveLength(1);
  });
}

// A machine held on purpose keeps its role too, though another host could take it: the owner is told which hold it is.
for (const [reserved_for, stays] of [
  ["records, until lifted", "Jason's MacBook is kept for its records, so its sessions stay there until that ends"],
  ["off: account blocked", "Jason's MacBook is switched off on purpose (reserved as \"off: account blocked\"), so its sessions wait there."],
] as const) {
  test(`a role on a host reserved as "${reserved_for}" stays, and the owner is told why, once`, async () => {
    const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
    const reserve = (reserved_for: string | undefined) => w.t.run(async (ctx: any) => {
      const mac = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "jason-mac");
      await ctx.db.patch(mac._id, { reserved_for });
    });
    // The other host stays up through the later sweeps, so only the hold keeps the role.
    const sweepAt = async (at: number) => {
      await w.t.run(async (ctx: any) => {
        const cloud = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "cloud-1");
        await ctx.db.patch(cloud._id, { last_seen: at });
      });
      return (await sweep(w.t, at)).outcomes;
    };
    await reserve(reserved_for);
    expect(await sweepAt(w.now)).toEqual([expect.objectContaining({ reason: "offline", moved: false })]);
    expect(await sweepAt(w.now + 5 * MIN)).toEqual([]);
    const lines = await notices(w.t, w.seed.ashot);
    expect(lines).toHaveLength(1);
    expect(lines[0].message).toContain(`@agent-quality is stuck: Jason's MacBook went offline for over 1 hour with work waiting, and ${stays}`);
    expect(lines[0].message).not.toContain("no always-on machine");
    expect((await w.t.run((ctx: any) => ctx.db.get(w.conv))).owner_device_id).toBe("jason-mac");
    // Lifted, the next sweep moves it.
    await reserve(undefined);
    expect(await sweepAt(w.now + 10 * MIN)).toEqual([expect.objectContaining({ moved: true, to: "cloud-1" })]);
  });
}

// A cloud host is booted by queued work, so its silence is no trouble; one switched off on purpose is booted by nothing.
test("a role on a cloud host that is switched off: its owner is told once, and hears nothing once that is lifted", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  const host = (more: object) => w.t.run(async (ctx: any) => {
    const mac = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "jason-mac");
    await ctx.db.patch(mac._id, more);
  });
  await host({ label: "Build host", platform: "linux", is_remote: true, cloud_host: { managed_by: "laptop", instance_id: "i-1", provider: "aws", state: "stopped", images: [], logins_held: [], at: w.now } });
  expect((await sweep(w.t, w.now)).outcomes).toEqual([]);
  await host({ reserved_for: "off until Friday" });
  expect((await sweep(w.t, w.now)).outcomes).toEqual([expect.objectContaining({ reason: "offline", moved: false })]);
  expect((await sweep(w.t, w.now + 5 * MIN)).outcomes).toEqual([]);
  const lines = await notices(w.t, w.seed.ashot);
  expect(lines).toHaveLength(1);
  expect(lines[0].message).toContain('Build host is switched off on purpose (reserved as "off until Friday"), so its sessions wait there.');
  expect((await w.t.run((ctx: any) => ctx.db.get(w.conv))).owner_device_id).toBe("jason-mac");
  await host({ reserved_for: undefined });
  expect((await sweep(w.t, w.now + 10 * MIN)).outcomes).toEqual([]);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.role._id))).failover).toBeUndefined();
  expect(await notices(w.t, w.seed.ashot)).toHaveLength(1);
});

// The incident on Nov 15: a floor bump marked @agent-quality stuck, its host
// updated minutes later, and the Stuck banner stayed for 16 hours.
test("a stuck line clears once the host serves again", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN, cloudHost: false });
  await sweep(w.t, w.now);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.role._id))).failover).toMatchObject({ reason: "offline" });
  await macBack(w);
  expect((await sweep(w.t, Date.now())).outcomes).toEqual([]);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.role._id))).failover).toBeUndefined();
});

test("a quiet host with nothing queued stays put", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN, queued: false });
  expect((await sweep(w.t, w.now)).outcomes).toEqual([]);
});

// Dec 21: the sweep was one mutation over every role and lost each retry to
// heartbeats, so no role failed over for 50 minutes. Only a role that needs
// something may reach a mutation, and that mutation judges it afresh.
test("the plan names only roles that need something", async () => {
  const plan = (w: Awaited<ReturnType<typeof world>>) => w.t.query(anyApi.roleFailover.planSweep, { now: w.now });
  expect(await plan(await world({ macQuietMs: MIN }))).toEqual({ checked: 1, roles: [] });
  const dead = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  expect(await plan(dead)).toEqual({ checked: 1, roles: [{ id: dead.role._id, handle: "agent-quality", clearLine: false, trouble: true }] });
});

test("a host that comes back between the plan and the move keeps its session", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  expect((await w.t.query(anyApi.roleFailover.planSweep, { now: w.now })).roles).toHaveLength(1);
  await macBack(w);
  expect(await w.t.mutation(anyApi.roleFailover.failOverRole, { role_id: w.role._id, now: w.now })).toBeNull();
  expect((await w.t.run((ctx: any) => ctx.db.get(w.conv))).owner_device_id).toBe("jason-mac");
});

// Move back always moves as the caller (review of ct-93807): a role admin
// never places a session on a teammate's machine that is not shared with them.
const failedOver = async (w: Awaited<ReturnType<typeof world>>) => {
  await sweep(w.t, w.now);
  return w.t.run(async (ctx: any) => ({ conv: await ctx.db.get(w.conv), role: await ctx.db.get(w.role._id) }));
};
const shareMac = (w: Awaited<ReturnType<typeof world>>) => w.t.run((ctx: any) => ctx.db.insert("device_shares", { user_id: w.seed.jason, device_id: "jason-mac", team_id: w.seed.team, shared_at: w.now }));
const macBack = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx: any) => {
  const mac = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "jason-mac");
  await ctx.db.patch(mac._id, { last_seen: Date.now() });
});

test("move back to a teammate's unshared machine is refused, naming who can", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  const before = await failedOver(w);
  await macBack(w);
  await expect(w.asAshot.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) })).rejects.toThrow("Only Jason can move it back to Jason's MacBook");
  const after = await w.t.run(async (ctx: any) => ({ conv: await ctx.db.get(w.conv), role: await ctx.db.get(w.role._id) }));
  expect(after.conv.owner_device_id).toBe("cloud-1");
  expect(String(after.conv.user_id)).toBe(String(w.seed.ashot));
  expect(after.role.failover).toEqual(before.role.failover);
});

test("move back onto a host still past the quiet threshold is refused", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await failedOver(w);
  await shareMac(w);
  await expect(w.asAshot.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) })).rejects.toThrow("Jason's MacBook is still offline");
  const conv = await w.t.run((ctx: any) => ctx.db.get(w.conv));
  expect(conv.owner_device_id).toBe("cloud-1");
});

test("move back is one action once the host is back and the caller may use it", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await failedOver(w);
  await shareMac(w);
  await macBack(w);
  await w.asAshot.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) });
  const after = await w.t.run(async (ctx: any) => ({ conv: await ctx.db.get(w.conv), role: await ctx.db.get(w.role._id) }));
  expect(after.conv.owner_device_id).toBe("jason-mac");
  // Account follows device: on a shared machine it runs under the machine's account again.
  expect(String(after.conv.user_id)).toBe(String(w.seed.jason));
  expect(after.role.failover).toBeUndefined();
  await expect(w.asAshot.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) })).rejects.toThrow(/no failover/);
});

test("the prior runner, not an admin, moves it back onto their own Mac", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await failedOver(w);
  await macBack(w);
  const asJason = w.t.withIdentity({ subject: `${w.seed.jason}|test` });
  // Jason is a plain member: the role's other moves stay closed to him.
  await expect(asJason.mutation(anyApi.orgRoles.move, { role_id: String(w.role._id), device_id: "jason-mac" })).rejects.toThrow(/Only an admin/);
  await asJason.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) });
  const after = await w.t.run(async (ctx: any) => ({ conv: await ctx.db.get(w.conv), role: await ctx.db.get(w.role._id) }));
  expect(after.conv.owner_device_id).toBe("jason-mac");
  expect(String(after.conv.user_id)).toBe(String(w.seed.jason));
  expect(after.role.failover).toBeUndefined();
});

test("keep here leaves the session where the move put it and clears the line", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await failedOver(w);
  const asJason = w.t.withIdentity({ subject: `${w.seed.jason}|test` });
  await asJason.mutation(anyApi.roleFailover.keepHere, { role_id: String(w.role._id) });
  const after = await w.t.run(async (ctx: any) => ({ conv: await ctx.db.get(w.conv), role: await ctx.db.get(w.role._id) }));
  expect(after.conv.owner_device_id).toBe("cloud-1");
  expect(after.role.failover).toBeUndefined();
  await expect(w.asAshot.mutation(anyApi.roleFailover.keepHere, { role_id: String(w.role._id) })).rejects.toThrow(/no failover/);
});

// Sprout (Nov 2026): after the sweep moved it, other moves took the session
// elsewhere and the Moved line kept naming a host it no longer ran on.
test("moving the session anywhere but the failover's host clears the line", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  expect((await failedOver(w)).role.failover).toMatchObject({ to: { device_id: "cloud-1" } });
  await w.t.run((ctx: any) => performReparentSessionToDevice(ctx, w.seed.ashot, { session_id: String(w.conv), device_id: "cloud-1" }));
  expect((await w.t.run((ctx: any) => ctx.db.get(w.role._id))).failover).toMatchObject({ to: { device_id: "cloud-1" } });
  await w.t.run((ctx: any) => performReparentSessionToDevice(ctx, w.seed.ashot, { session_id: String(w.conv), device_id: "ashot-mac" }));
  expect((await w.t.run((ctx: any) => ctx.db.get(w.role._id))).failover).toBeUndefined();
});

// Hobb (Dec 19): failed over to a Linux host, then moved by a migration that
// writes owner_device_id directly, not through the reparent; the Moved line
// stayed and its Move back named an offline Mac.
test("a move by any path off the failover's host clears the line on the next sweep", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await failedOver(w);
  await w.t.run((ctx: any) => ctx.db.patch(w.conv, { owner_device_id: "ashot-mac" }));
  await sweep(w.t, w.now + 5 * MIN);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.role._id))).failover).toBeUndefined();
});

// Review of ct-115962: a move that throws rolls back its whole mutation, so
// the clear commits in one of its own, before the move is tried.
test("a false line clears in its own mutation, before any move", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await w.t.run((ctx: any) => ctx.db.patch(w.role._id, { failover: { at: w.now - 2 * 60 * MIN, reason: "offline", owner_user_id: w.seed.ashot,
    from: { device_id: "jason-mac", label: "Jason's MacBook", user_id: w.seed.jason }, to: { device_id: "cloud-9", label: "cloud-9", user_id: w.seed.ashot } } }));
  expect((await w.t.query(anyApi.roleFailover.planSweep, { now: w.now })).roles).toEqual([expect.objectContaining({ clearLine: true, trouble: true })]);
  await w.t.mutation(anyApi.roleFailover.clearFalseLine, { role_id: w.role._id, now: w.now });
  const after = await w.t.run(async (ctx: any) => ({ role: await ctx.db.get(w.role._id), conv: await ctx.db.get(w.conv) }));
  expect(after.role.failover).toBeUndefined();
  expect(after.conv.owner_device_id).toBe("jason-mac");
  expect(await notices(w.t, w.seed.ashot)).toEqual([]);
});

test("roleMoveBackState: only a host the viewer may use, and only once it is back", () => {
  const now = 10_000_000;
  const f = { at: 0, reason: "offline" as const, owner_user_id: "a", from: { device_id: "mac", label: "Mac", user_id: "j" }, to: { device_id: "c", label: "c", user_id: "a" } };
  expect(roleMoveBackState(f, [], now)).toBe("not_yours");
  // Same device id under another account is not that machine.
  expect(roleMoveBackState(f, [{ device_id: "mac", user_id: "a", last_seen: now }], now)).toBe("not_yours");
  expect(roleMoveBackState(f, [{ device_id: "mac", user_id: "j", last_seen: now - ROLE_FAILOVER_QUIET_MS }], now)).toBe("offline");
  expect(roleMoveBackState(f, [{ device_id: "mac", user_id: "j", last_seen: now - MIN }], now)).toBe("ok");
  expect(moveBackRefusal(f, "not_yours", () => "Jason")).toBe("Only Jason can move it back to Mac");
  expect(moveBackRefusal(f, "offline", () => "Jason")).toBe("Mac is still offline");
});

test("hostTrouble folds in the unhealthy-host checks", () => {
  const now = 10_000_000;
  const up = { device_id: "d", last_seen: now - 1000 };
  const opts = { now, roster: [], minCliVersion: "1.5.0", lastFailoverAt: 0 };
  expect(hostTrouble(up, {}, opts)).toBeNull();
  expect(hostTrouble({ ...up, cli_version: "1.4.9" }, {}, opts)).toBe("below_floor");
  expect(hostTrouble({ ...up, loop_freeze_1h_ms: 130_000 }, {}, opts)).toBe("freezing");
  expect(hostTrouble(up, { pane_refused_at: now - 5000 }, opts)).toBe("pane_refused");
  // Freezing moves nothing, so it never hides a reason that does.
  expect(hostTrouble({ ...up, loop_freeze_1h_ms: 130_000 }, { pane_refused_at: now - 5000 }, opts)).toBe("pane_refused");
  expect(hostTrouble({ ...up, loop_freeze_1h_ms: 130_000, cli_version: "1.4.9" }, {}, opts)).toBe("below_floor");
  // A refusal from before the last failover is already handled.
  expect(hostTrouble(up, { pane_refused_at: now - 5000 }, { ...opts, lastFailoverAt: now - 1000 })).toBeNull();
  // A sleeping cloud host that queued work boots is not down.
  const managed = { device_id: "c", last_seen: now - 2 * ROLE_FAILOVER_QUIET_MS, is_remote: true, platform: "linux", cloud_host: { managed_by: "lap", state: "stopped", at: now - 1000 } };
  expect(hostTrouble(managed, {}, opts)).toBeNull();
  expect(hostTrouble({ ...managed, cloud_wake: { status: "failed" } }, {}, opts)).toBe("offline");
});

test("a machine that has the session's checkout comes before a healthier one without it", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  // Seen later and quieter than cloud-2, but it has another project.
  await w.t.run(async (ctx: any) => {
    const one = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "cloud-1");
    await ctx.db.patch(one._id, { last_seen: w.now, local_project_roots: ["/home/ubuntu/src/other"] });
    await ctx.db.insert("devices", { user_id: w.seed.ashot, device_id: "cloud-2", label: "cloud-2", platform: "linux", is_remote: true, last_seen: w.now - 30_000, loop_freeze_1h_ms: 5_000, local_project_roots: ["/home/ubuntu/src/union"] });
  });
  expect((await sweep(w.t, w.now)).outcomes).toEqual([expect.objectContaining({ moved: true, to: "cloud-2" })]);
  // The session's own thread says from where, to where and why.
  const line = await w.t.run(async (ctx: any) => (await ctx.db.query("messages").collect()).find((m: any) => m.subtype === "machine_switch"));
  expect(parseMachineSwitchNotice(line.content)).toEqual({ toLabel: "Cloud Linux", fromLabel: "Jason's MacBook", why: "Jason's MacBook went offline for over 1 hour with work waiting", machineChanged: true });
});

test("with the checkout on no machine the healthiest still takes it, and a home folder is on every machine", () => {
  const session = { project_path: "/Users/jason/src/union", git_root: undefined };
  expect(hasSessionFolder({ local_project_roots: ["/home/ubuntu/src/union"] }, session)).toBe(true);
  expect(hasSessionFolder({ local_project_roots: ["/home/ubuntu/src/union-two"] }, session)).toBe(false);
  expect(hasSessionFolder({ local_project_roots: [] }, { project_path: "/Users/jason", git_root: undefined })).toBe(true);
  const now = 10_000_000;
  const only = { device_id: "a", last_seen: now, is_remote: true, platform: "linux" };
  expect(pickFailoverHost([only], "x", { now, minCliVersion: null, hasFolder: () => false })?.device_id).toBe("a");
});

test("pickFailoverHost takes the healthiest always-on machine", () => {
  const now = 10_000_000;
  const a = { device_id: "a", last_seen: now - 1000, is_remote: true, platform: "linux", loop_freeze_1h_ms: 50_000 };
  const b = { device_id: "b", last_seen: now - 5000, is_remote: true, platform: "linux", loop_freeze_1h_ms: 1000 };
  const laptop = { device_id: "l", last_seen: now, platform: "darwin" };
  const old = { device_id: "o", last_seen: now, is_remote: true, platform: "linux", cli_version: "1.0.0" };
  const opts = { now, minCliVersion: "1.5.0" };
  expect(pickFailoverHost([a, b, laptop, old], "x", opts)?.device_id).toBe("b");
  expect(pickFailoverHost([a, b], "b", opts)?.device_id).toBe("a");
  expect(pickFailoverHost([laptop, old], "x", opts)).toBeNull();
  // A machine that freezes past the alert bar is no destination, even alone.
  const slow = { ...a, device_id: "s", loop_freeze_1h_ms: LOOP_FREEZE_ALERT_MS };
  expect(pickFailoverHost([slow, a], "x", opts)?.device_id).toBe("a");
  expect(pickFailoverHost([slow], "x", opts)).toBeNull();
});

test("the line names the account when the move changed it", () => {
  const f = { at: 0, reason: "offline" as const, owner_user_id: "u1", from: { device_id: "m", label: "Mac", user_id: "u2" }, to: { device_id: "c", label: "cloud-1", user_id: "u3" }, cross_user: true };
  expect(roleFailoverLine("eng", f, "u1", () => "Dana")).toContain("It now runs and bills under Dana.");
  expect(roleFailoverLine("eng", { ...f, cross_user: false }, "u1", () => "Dana")).not.toContain("bills");
});

test("a standing session that is a registered one is never failed over", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await w.t.run((ctx: any) => ctx.db.patch(w.conv, { register_only: true }));
  const out = await sweep(w.t, w.now);
  expect(out.outcomes).toEqual([]);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.conv))).owner_device_id).toBe("jason-mac");
  expect(await notices(w.t, w.seed.ashot)).toEqual([]);
});

const patchMac = (w: Awaited<ReturnType<typeof world>>, fields: Record<string, unknown>) => w.t.run(async (ctx: any) => {
  const mac = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "jason-mac");
  await ctx.db.patch(mac._id, fields);
});
const roleAndConv = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx: any) => ({ conv: await ctx.db.get(w.conv), role: await ctx.db.get(w.role._id) }));
const slowMac = (w: Awaited<ReturnType<typeof world>>) => patchMac(w, { last_seen: w.now - 1000, loop_freeze_1h_ms: LOOP_FREEZE_ALERT_MS });

for (const cloudHost of [true, false]) {
  test(`a host that is up and only freezing keeps its session and tells the owner nothing (${cloudHost ? "with" : "without"} another host)`, async () => {
    const w = await world({ macQuietMs: MIN, cloudHost });
    await slowMac(w);
    expect(await w.t.query(anyApi.roleFailover.planSweep, { now: w.now })).toEqual({ checked: 1, roles: [] });
    for (const at of [w.now, w.now + 30_000]) expect((await sweep(w.t, at)).outcomes).toEqual([]);
    expect(await w.t.mutation(anyApi.roleFailover.failOverRole, { role_id: w.role._id, now: w.now })).toBeNull();
    const after = await roleAndConv(w);
    expect(after.conv.owner_device_id).toBe("jason-mac");
    expect(after.role.failover).toBeUndefined();
    expect(after.role.failover_moved_at).toBeUndefined();
    expect(await notices(w.t, w.seed.ashot)).toEqual([]);
  });
}

test("a freezing host whose pane refused input still loses the session, for the refusal", async () => {
  const w = await world({ macQuietMs: MIN });
  await slowMac(w);
  await w.t.run((ctx: any) => ctx.db.patch(w.conv, { pane_refused_at: w.now - MIN }));
  expect((await sweep(w.t, w.now)).outcomes).toEqual([expect.objectContaining({ reason: "pane_refused", moved: true, to: "cloud-1" })]);
});

test("a stuck line clears once the host is back, even while it freezes", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN, cloudHost: false });
  await sweep(w.t, w.now);
  expect((await roleAndConv(w)).role.failover).toMatchObject({ reason: "offline" });
  // No move happened, so no pause starts.
  expect((await roleAndConv(w)).role.failover_moved_at).toBeUndefined();
  await slowMac(w);
  expect((await sweep(w.t, w.now)).outcomes).toEqual([]);
  expect((await roleAndConv(w)).role.failover).toBeUndefined();
  expect(await notices(w.t, w.seed.ashot)).toHaveLength(1);
});

// Every way back clears the line; none of them may end the pause with it.
const waysBack: [string, (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>][] = [
  ["Move back", async (w) => { await shareMac(w); await w.asAshot.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) }); }],
  ["a pull onto the old host", async (w) => { await shareMac(w); await w.t.run((ctx: any) => performReparentSessionToDevice(ctx, w.seed.ashot, { session_id: String(w.conv), device_id: "jason-mac" })); }],
  ["a write of the session's machine", (w) => w.t.run((ctx: any) => ctx.db.patch(w.conv, { owner_device_id: "jason-mac", user_id: w.seed.jason }))],
];
for (const [way, back] of waysBack) {
  test(`the pause between moves holds after ${way}`, async () => {
    const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
    expect((await failedOver(w)).role.failover_moved_at).toBe(w.now);
    await macBack(w);
    await back(w);
    // The old host refuses input at once: a reason that does move a session.
    const refuse = (at: number) => w.t.run((ctx: any) => ctx.db.patch(w.conv, { pane_refused_at: at }));
    await refuse(w.now + MIN);
    const early = w.now + ROLE_FAILOVER_COOLDOWN_MS - MIN;
    await patchMac(w, { last_seen: early });
    expect((await sweep(w.t, early)).outcomes).toEqual([]);
    const held = await roleAndConv(w);
    expect(held.conv.owner_device_id).toBe("jason-mac");
    expect(held.role.failover).toBeUndefined();
    expect(held.role.failover_moved_at).toBe(w.now);

    const late = w.now + ROLE_FAILOVER_COOLDOWN_MS + MIN;
    await w.t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { last_seen: late }); });
    expect((await sweep(w.t, late)).outcomes).toEqual([expect.objectContaining({ reason: "pane_refused", moved: true })]);
  });
}

// Counted from the last move, a refusal stays the reason until it is handled:
// counted from the stuck line, it was gone on the next sweep, the line cleared,
// and the sweep after that told the owner again.
for (const freezing of [true, false]) {
  test(`a refused pane with no other machine tells the owner once in an hour of sweeps (${freezing ? "freezing" : "quick"} host)`, async () => {
    const w = await world({ macQuietMs: MIN, cloudHost: false });
    await w.t.run((ctx: any) => ctx.db.patch(w.conv, { pane_refused_at: w.now - MIN }));
    for (let at = w.now; at <= w.now + 60 * MIN; at += 5 * MIN) {
      await patchMac(w, { last_seen: at, loop_freeze_1h_ms: freezing ? LOOP_FREEZE_ALERT_MS : 0 });
      await sweep(w.t, at);
    }
    const after = await roleAndConv(w);
    expect(after.conv.owner_device_id).toBe("jason-mac");
    expect(after.role.failover).toMatchObject({ reason: "pane_refused", from: { device_id: "jason-mac" } });
    expect(await notices(w.t, w.seed.ashot)).toHaveLength(1);
  });
}

const settled: [string, string, (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>][] = [
  ["Move back", "jason-mac", async (w) => { await shareMac(w); await w.asAshot.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) }); }],
  ["Keep here", "cloud-1", (w) => w.asAshot.mutation(anyApi.roleFailover.keepHere, { role_id: String(w.role._id) })],
];
for (const [way, host, settle] of settled) {
  test(`after ${way}, a refusal from before the move does not move the session once the hour is over`, async () => {
    const w = await world({ macQuietMs: MIN });
    // A second always-on machine, so the session could leave either host.
    await w.t.run((ctx: any) => ctx.db.insert("devices", { user_id: w.seed.ashot, device_id: "cloud-2", label: "cloud-2", platform: "linux", is_remote: true, last_seen: w.now - 20_000 }));
    await w.t.run((ctx: any) => ctx.db.patch(w.conv, { pane_refused_at: w.now - MIN }));
    expect((await sweep(w.t, w.now)).outcomes).toEqual([expect.objectContaining({ reason: "pane_refused", moved: true, to: "cloud-1" })]);
    await settle(w);
    expect((await roleAndConv(w)).conv.pane_refused_at).toBe(w.now - MIN);
    const late = w.now + ROLE_FAILOVER_COOLDOWN_MS + MIN;
    await w.t.run(async (ctx: any) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { last_seen: late }); });
    expect((await sweep(w.t, late)).outcomes).toEqual([]);
    expect((await roleAndConv(w)).conv.owner_device_id).toBe(host);
  });
}

// A role that stays on its machine (org_roles.stays_put): the sweep never
// moves it, whatever is wrong, and its owner still hears about it once.
type World = Awaited<ReturnType<typeof world>>;
const stay = (w: World, on = true) => w.asAshot.mutation(anyApi.roleFailover.setStaysPut, { role_id: String(w.role._id), on });
const setFloor = (w: World, value: string) => w.t.run((ctx: any) => ctx.db.insert("system_config", { key: "min_cli_version", value, updated_at: w.now }));
/** A sweep later on, with the cloud host still beating. */
const sweepAt = async (w: World, now: number) => {
  await w.t.run(async (ctx: any) => { const c = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "cloud-1"); await ctx.db.patch(c._id, { last_seen: now }); });
  return sweep(w.t, now);
};
const queueWake = (w: World) => w.t.run((ctx: any) => ctx.db.insert("pending_messages", { conversation_id: w.conv, from_user_id: w.seed.ashot, owner_user_id: w.seed.jason, content: "wake", status: "pending", origin: "scheduler", created_at: w.now, retry_count: 0 } as any));

const TROUBLES: Array<[string, number, (w: World) => Promise<unknown>, string]> = [
  ["offline", ROLE_FAILOVER_QUIET_MS + MIN, async () => {}, "went offline for over 1 hour"],
  ["below_floor", 10_000, async (w) => { await setFloor(w, "1.5.0"); await patchMac(w, { cli_version: "1.4.0" }); }, "is too old, with work waiting"],
  ["pane_refused", 10_000, (w) => w.t.run((ctx: any) => ctx.db.patch(w.conv, { pane_refused_at: w.now - 5000 })), "stopped taking input"],
];

for (const [reason, macQuietMs, harm, words] of TROUBLES) {
  test(`stays put, ${reason}: nothing moves across sweeps, and the owner hears once with Move now's machine`, async () => {
    const w = await world({ macQuietMs });
    await harm(w);
    await stay(w);
    expect((await sweep(w.t, w.now)).outcomes).toEqual([expect.objectContaining({ reason, moved: false })]);
    expect((await sweepAt(w, w.now + 5 * MIN)).outcomes).toEqual([]);
    const { conv, role } = await roleAndConv(w);
    expect(conv.owner_device_id).toBe("jason-mac");
    expect(role.failover).toMatchObject({ reason, kept: true, from: { label: "Jason's MacBook" }, next: { device_id: "cloud-1" } });
    expect(role.failover.to).toBeUndefined();
    const lines = await notices(w.t, w.seed.ashot);
    expect(lines).toHaveLength(1);
    expect(lines[0].message).toStartWith("@agent-quality is waiting: ");
    expect(lines[0].message).toContain("Jason's MacBook ");
    expect(lines[0].message).toContain(words);
    expect(lines[0].message).toEndWith(`it is set to stay on its machine.${reason === "below_floor" ? " Only a teammate can update it." : ""} Move now on its page takes it to cloud-1.`);
  });

  test(`free to move, ${reason}: the sweep moves it and records why and from where`, async () => {
    const w = await world({ macQuietMs });
    await harm(w);
    expect((await sweep(w.t, w.now)).outcomes).toEqual([expect.objectContaining({ reason, moved: true, to: "cloud-1" })]);
    const { conv, role } = await roleAndConv(w);
    expect(conv.owner_device_id).toBe("cloud-1");
    expect(role.moves).toEqual([{ at: expect.any(Number), reason, from: { device_id: "jason-mac", label: "Jason's MacBook" }, to: { device_id: "cloud-1", label: "cloud-1" } }]);
  });
}

test("stays put on a machine that is held: the line says which hold it is, with no Move now and no Update", async () => {
  const w = await world({ macQuietMs: 10_000 });
  await setFloor(w, "1.5.0");
  await patchMac(w, { cli_version: "1.4.0", reserved_for: "records, until lifted" });
  await stay(w);
  await sweep(w.t, w.now);
  const { conv, role } = await roleAndConv(w);
  expect(conv.owner_device_id).toBe("jason-mac");
  expect(role.failover).toMatchObject({ reason: "below_floor", kept: true, stays: expect.stringContaining("is kept for its records") });
  expect(role.failover.next).toBeUndefined();
  const [line] = await notices(w.t, w.seed.ashot);
  expect(line.message).toEndWith("it is set to stay on its machine; Jason's MacBook is kept for its records, so its sessions stay there until that ends.");
  await expect(w.asAshot.mutation(anyApi.roleFailover.moveNow, { role_id: String(w.role._id), device_id: "cloud-1" })).rejects.toThrow("kept for its records");
  // The hold ends: the next sweep offers the machine again.
  await patchMac(w, { reserved_for: undefined });
  await sweepAt(w, w.now + 5 * MIN);
  const after = (await roleAndConv(w)).role.failover;
  expect(after).toMatchObject({ kept: true, next: { device_id: "cloud-1" } });
  expect(after.stays).toBeUndefined();
});

test("stays put with nothing queued: an offline machine shows on the role, and the owner hears when work waits", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN, queued: false });
  await stay(w);
  await sweep(w.t, w.now);
  expect((await roleAndConv(w)).role.failover).toMatchObject({ reason: "offline", kept: true, idle: true });
  expect(await notices(w.t, w.seed.ashot)).toHaveLength(0);
  await queueWake(w);
  await sweepAt(w, w.now + 5 * MIN);
  await sweepAt(w, w.now + 10 * MIN);
  expect((await roleAndConv(w)).role.failover.idle).toBeUndefined();
  expect(await notices(w.t, w.seed.ashot)).toHaveLength(1);
});

test("stays put on a machine that only freezes: nothing moves and the owner hears nothing, as for any role", async () => {
  const w = await world({ macQuietMs: 10_000 });
  await slowMac(w);
  await stay(w);
  for (const at of [w.now, w.now + 5 * MIN]) expect((await sweepAt(w, at)).outcomes).toEqual([]);
  const { conv, role } = await roleAndConv(w);
  expect(conv.owner_device_id).toBe("jason-mac");
  expect(role.failover).toBeUndefined();
  expect(await notices(w.t, w.seed.ashot)).toEqual([]);
});

test("stays put, refusing input and then offline: the owner hears again, since the machine now takes nothing", async () => {
  const w = await world({ macQuietMs: 10_000 });
  await w.t.run((ctx: any) => ctx.db.patch(w.conv, { pane_refused_at: w.now - 5000 }));
  await stay(w);
  await sweep(w.t, w.now);
  await patchMac(w, { last_seen: w.now - ROLE_FAILOVER_QUIET_MS - MIN });
  await sweepAt(w, w.now + 5 * MIN);
  await sweepAt(w, w.now + 10 * MIN);
  expect((await notices(w.t, w.seed.ashot)).map((n: any) => /offline/.test(n.message))).toEqual([false, true]);
});

test("the line of a role that stays put clears once its machine serves again", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await stay(w);
  await sweep(w.t, w.now);
  await patchMac(w, { last_seen: Date.now() });
  await sweep(w.t, Date.now());
  expect((await roleAndConv(w)).role.failover).toBeUndefined();
});

test("turned off again, the next sweep moves it", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await stay(w);
  await sweep(w.t, w.now);
  await stay(w, false);
  await sweepAt(w, w.now + 5 * MIN);
  const { conv, role } = await roleAndConv(w);
  expect(conv.owner_device_id).toBe("cloud-1");
  expect(role.failover).toMatchObject({ to: { device_id: "cloud-1" } });
  expect(role.failover.kept).toBeUndefined();
});

test("a move by hand still works on a role that stays put, and is recorded", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await stay(w);
  await sweep(w.t, w.now);
  await w.asAshot.mutation(anyApi.orgRoles.move, { role_id: String(w.role._id), device_id: "cloud-1" });
  const { conv, role } = await roleAndConv(w);
  expect(conv.owner_device_id).toBe("cloud-1");
  expect(role).toMatchObject({ stays_put: true, moves: [{ from: { label: "Jason's MacBook" }, to: { label: "cloud-1" }, by: w.seed.ashot }] });
  expect(role.moves[0].reason).toBeUndefined();
  expect(role.failover).toBeUndefined();
});

test("Move now takes it to the named machine, keeps the setting, and offers Move back", async () => {
  const w = await world({ macQuietMs: ROLE_FAILOVER_QUIET_MS + MIN });
  await stay(w);
  await sweep(w.t, w.now);
  const press = (as: any, device_id = "cloud-1") => as.mutation(anyApi.roleFailover.moveNow, { role_id: String(w.role._id), device_id });
  await expect(press(w.t.withIdentity({ subject: `${w.seed.jason}|test` }))).rejects.toThrow(/Only an admin/);
  // A laptop is not a machine the line would name.
  await expect(press(w.asAshot, "ashot-mac")).rejects.toThrow("That machine can't take it now");
  await press(w.asAshot);
  const { conv, role } = await roleAndConv(w);
  expect(conv.owner_device_id).toBe("cloud-1");
  expect(role).toMatchObject({ stays_put: true, failover: { reason: "offline", from: { device_id: "jason-mac" }, to: { device_id: "cloud-1" }, cross_user: true }, moves: [{ reason: "offline", by: w.seed.ashot }] });
  expect(role.failover.kept).toBeUndefined();
  await expect(press(w.asAshot)).rejects.toThrow("not waiting on its machine");
});

test("a move back starts an hour of its own, however long ago the sweep moved the session", async () => {
  const w = await world({ macQuietMs: 10_000 });
  const refuse = (at: number) => w.t.run((ctx: any) => ctx.db.patch(w.conv, { pane_refused_at: at }));
  await refuse(w.now - 5000);
  await shareMac(w);
  await sweep(w.t, w.now - 30 * MIN);
  expect((await roleAndConv(w)).conv.owner_device_id).toBe("cloud-1");
  await w.asAshot.mutation(anyApi.roleFailover.moveBack, { role_id: String(w.role._id) });
  const moved = Date.now();
  await refuse(moved + MIN);
  await patchMac(w, { last_seen: moved + 55 * MIN });
  await sweepAt(w, moved + 55 * MIN);
  expect((await roleAndConv(w)).conv.owner_device_id).toBe("jason-mac");
  await patchMac(w, { last_seen: moved + 62 * MIN });
  await sweepAt(w, moved + 62 * MIN);
  expect((await roleAndConv(w)).conv.owner_device_id).toBe("cloud-1");
});

test("only someone who runs the role sets whether it stays", async () => {
  const w = await world({ macQuietMs: MIN });
  const asJason = w.t.withIdentity({ subject: `${w.seed.jason}|test` });
  await expect(asJason.mutation(anyApi.roleFailover.setStaysPut, { role_id: String(w.role._id), on: true })).rejects.toThrow(/Only an admin/);
  expect((await roleAndConv(w)).role.stays_put).toBeUndefined();
});

test("a too old machine that can't update itself says so on the line, whether the role stays or found no other", async () => {
  for (const stays of [true, false]) {
    const w = await world({ macQuietMs: 10_000, cloudHost: false });
    await setFloor(w, "1.5.0");
    await patchMac(w, { cli_version: "1.4.0", can_self_update: false, distribution: "source" });
    if (stays) await stay(w);
    await sweep(w.t, w.now);
    expect((await roleAndConv(w)).role.failover).toMatchObject({ reason: "below_floor", update_blocked: "runs from source" });
    expect((await notices(w.t, w.seed.ashot))[0].message).toContain("It can't update itself: runs from source.");
  }
});

test("Update is the machine's own account's, waits for a run under way, and is offered only for a too old machine", () => {
  const f = { at: 0, reason: "below_floor" as const, owner_user_id: "u1", from: { device_id: "m", label: "Mac", user_id: "u1" }, kept: true };
  const row = { held: false, failed: false };
  expect(roleHostUpdateState(f, "u1", row)).toBe("ok");
  expect(roleHostUpdateState(f, "u1", { held: true, failed: false })).toBe("updating");
  expect(roleHostUpdateState(f, "u1", { held: false, failed: true })).toBe("failed");
  expect(roleHostUpdateState(f, "u2", undefined)).toBe("not_yours");
  expect(roleHostUpdateState({ ...f, update_blocked: "runs from source" }, "u1", row)).toBe("blocked");
  expect(roleHostUpdateState({ ...f, reason: "freezing" }, "u1", row)).toBeNull();
  expect(roleHostUpdateState({ ...f, stays: "Mac is kept for its records" }, "u1", row)).toBeNull();
  expect(roleFailoverLine("eng", f, "u1", () => "Dana")).toBe("@eng is waiting: Codecast on Mac is too old, with work waiting, and it is set to stay on its machine; no always-on machine can run it. Update on its page brings it up to date.");
});
