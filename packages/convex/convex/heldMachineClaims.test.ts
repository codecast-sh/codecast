import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { pickOwnerDevice } from "./deviceRouting";
import { enqueueStartSession, machinesOf } from "./lib/startQueue";
import { performRegisterManagedSession } from "./managedSessions";
import { performResumeWithoutSource } from "./sessionMigrationResume";
import { canRun } from "@codecast/shared/contracts";
import { performBeginSession, performCreateBatch } from "./sessionMigrations";
import { claimPendingMessageForDaemon } from "./pendingMessages";
import { planMigration } from "./lib/sessionMigrationPlan";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(30_000);

// A machine switched off on purpose keeps its sessions, and one kept for its
// records lets them go as any machine does. Besides a move by a person (devices.heldMoves.test.ts), a daemon
// can take one: by claiming it, by registering a process for it, or by being
// the machine a start is routed to. None of these may, whether the held
// machine is up or not, and what a person wrote to the session stays queued.
const TOKEN = "held-machine-claims-token";
const ROOT = "/home/me/app";

async function setup(reserved_for: string | undefined, up: boolean) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "me" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 });
    // The other machine is up and has the checkout, so every claim and route would pick it.
    await ctx.db.insert("devices", { user_id: user, device_id: "other", label: "Other", platform: "linux", last_seen: now, local_project_roots: [ROOT] });
    await ctx.db.insert("devices", { user_id: user, device_id: "kept", label: "Kept", platform: "linux", is_remote: true, last_seen: up ? now : now - 60 * 60_000, reserved_for });
    const conv = await ctx.db.insert("conversations", {
      user_id: user, session_id: "s1", owner_device_id: "kept", agent_type: "claude_code", project_path: ROOT,
      status: "active", is_private: true, message_count: 1, started_at: now, updated_at: now,
    });
    const message = await ctx.db.insert("pending_messages", { conversation_id: conv, from_user_id: user, owner_user_id: user, content: "please go on", status: "pending", created_at: now, retry_count: 0 });
    return { user, conv, message };
  });
  const claim = { api_token: TOKEN, conversation_id: ids.conv, device_id: "other" };
  return {
    t, ...ids,
    setOwner: (owner_device_id?: string) => t.mutation(api.devices.setConversationOwner, { api_token: TOKEN, conversation_id: ids.conv, owner_device_id }),
    claimForStart: () => t.mutation(api.devices.claimConversationForStart, claim),
    claimStarted: () => t.mutation(api.devices.claimConversation, claim),
    register: () => t.run((ctx) => performRegisterManagedSession(ctx, ids.user, { session_id: "s1", pid: 7, conversation_id: ids.conv, device_id: "other" })),
    start: (targetDeviceId?: string) => t.run((ctx) => enqueueStartSession(ctx, ids.user, { conversationId: ids.conv, agentType: "claude", projectPath: ROOT, targetDeviceId })),
    after: () => t.run(async (ctx) => {
      const conv = (await ctx.db.get(ids.conv))!;
      return {
        owner: conv.owner_device_id,
        note: conv.session_error,
        starts: (await ctx.db.query("daemon_commands").collect()).map((c) => [c.command, c.target_device_id]),
        registered: (await ctx.db.query("managed_sessions").collect()).length,
      };
    }),
  };
}

for (const [reserved_for, why] of [["off: account blocked", "Kept is switched off on purpose"]] as const) {
  for (const up of [true, false]) {
    describe(`a session on a machine reserved as "${reserved_for}", ${up ? "online" : "offline"}`, () => {
      test("setConversationOwner refuses to give it to another machine, or to none", async () => {
        const s = await setup(reserved_for, up);
        await expect(s.setOwner("other")).rejects.toThrow(why);
        await expect(s.setOwner(undefined)).rejects.toThrow(why);
        await s.setOwner("kept");
        expect((await s.after()).owner).toBe("kept");
      });

      test("another machine cannot claim or register it", async () => {
        const s = await setup(reserved_for, up);
        expect(await s.claimForStart()).toEqual({ won: false, owner: "kept" });
        expect(await s.claimStarted()).toEqual({ ok: false, owner: "kept" });
        expect(await s.register()).toEqual({ notOwner: true, owner: "kept" });
        expect(await s.after()).toEqual({ owner: "kept", note: undefined, starts: [], registered: 0 });
      });

      test("a start that names no machine goes to its owner, and says why when it has to wait", async () => {
        const s = await setup(reserved_for, up);
        expect(await s.start()).not.toBeNull();
        const after = await s.after();
        expect(after).toMatchObject({ owner: "kept", starts: [["start_session", "kept"]] });
        if (up) expect(after.note).toBeUndefined();
        else expect(after.note).toContain(why);
      });

      test("a start that names another machine waits and says why", async () => {
        const s = await setup(reserved_for, up);
        expect(await s.start("other")).toBeNull();
        expect(await s.after()).toMatchObject({ owner: "kept", starts: [], note: expect.stringContaining(why) });
      });

      test("a message to it stays queued for its own machine", async () => {
        const s = await setup(reserved_for, up);
        await s.claimForStart();
        await s.register();
        await s.start("other");
        const take = (device: string) => s.t.run((ctx) => claimPendingMessageForDaemon(ctx, s.message, s.user, device));
        expect(await take("other")).toBeNull();
        expect(await s.t.run(async (ctx) => (await ctx.db.get(s.message))!.status)).toBe("pending");
        expect((await take("kept"))?.content).toBe("please go on");
      });
    });
  }
}

test("with any other reservation, or none, an offline machine's session is taken over as before", async () => {
  for (const other of ["Union CI", "records, until lifted", undefined]) {
    for (const take of ["claimForStart", "claimStarted", "register", "start"] as const) {
      const s = await setup(other, false);
      await s[take]();
      expect((await s.after()).owner).toBe("other");
    }
    const s = await setup(other, false);
    await s.setOwner("other");
    expect((await s.after()).owner).toBe("other");
  }
});

// The other direction: a session that is on another machine does not go to a held one either, by any of the same ways.
async function setupElsewhere(reserved_for: string | undefined, more: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "me" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 });
    await ctx.db.insert("devices", { user_id: user, device_id: "laptop", label: "Laptop", platform: "darwin", last_seen: now, local_project_roots: [ROOT] });
    // Another cloud host, which a daemon elsewhere may take a session from while it is up.
    await ctx.db.insert("devices", { user_id: user, device_id: "home", label: "Home", platform: "linux", is_remote: true, last_seen: now, local_project_roots: [ROOT] });
    await ctx.db.insert("devices", { user_id: user, device_id: "kept", label: "Kept", platform: "linux", is_remote: true, last_seen: now, reserved_for });
    const conv = await ctx.db.insert("conversations", {
      user_id: user, session_id: "s1", owner_device_id: "home", agent_type: "claude_code", project_path: ROOT,
      status: "active", is_private: true, message_count: 0, started_at: now, updated_at: now, ...more,
    });
    return { user, conv };
  });
  const place = { api_token: TOKEN, conversation_id: ids.conv, device_id: "kept", project_path: ROOT };
  const reconfigure = (args: Record<string, string>) =>
    t.withIdentity({ subject: `${ids.user}|session` }).mutation(api.conversations.reconfigureSession, { conversation_id: ids.conv, ...args });
  return {
    t, ...ids, reconfigure,
    claimStarted: () => t.mutation(api.devices.claimConversation, { api_token: TOKEN, conversation_id: ids.conv, device_id: "kept" }),
    register: () => t.run((ctx) => performRegisterManagedSession(ctx, ids.user, { session_id: "s1", pid: 7, conversation_id: ids.conv, device_id: "kept" })),
    start: () => t.run((ctx) => enqueueStartSession(ctx, ids.user, { conversationId: ids.conv, agentType: "claude", projectPath: ROOT, targetDeviceId: "kept" })),
    place: () => t.mutation(api.cloud.placeConversation, { ...place, start: false }),
    claimCheckout: () => t.mutation(api.cloud.claimSharedCheckout, place),
    after: () => t.run(async (ctx) => ({
      conv: (await ctx.db.get(ids.conv))!,
      commands: (await ctx.db.query("daemon_commands").collect()).map((c) => c.command),
      registered: (await ctx.db.query("managed_sessions").collect()).length,
    })),
  };
}

for (const [reserved_for, why] of [["records, until lifted", "Kept is kept for its records"], ["off: account blocked", "Kept is switched off on purpose"]] as const) {
  describe(`a session elsewhere and a machine reserved as "${reserved_for}"`, () => {
    test("the held machine cannot claim or register it", async () => {
      const s = await setupElsewhere(reserved_for);
      expect(await s.claimStarted()).toEqual({ ok: false, owner: "home" });
      expect(await s.register()).toEqual({ notOwner: true, owner: "home" });
      const after = await s.after();
      expect(after.conv.owner_device_id).toBe("home");
      expect(after).toMatchObject({ commands: [], registered: 0 });
    });

    test("a start named for the held machine sends nothing and says why", async () => {
      const s = await setupElsewhere(reserved_for);
      expect(await s.start()).toBeNull();
      const after = await s.after();
      expect(after.conv).toMatchObject({ owner_device_id: "home", session_error: expect.stringContaining(why) });
      expect(after.commands).toEqual([]);
    });

    test.each(["target_device_id", "cloud_device_id"])("a blank session is not reconfigured onto it with %s, and nothing changes", async (field) => {
      const s = await setupElsewhere(reserved_for);
      const before = await s.after();
      await expect(s.reconfigure({ [field]: "kept", project_path: "/home/me/other" })).rejects.toThrow(why);
      expect(await s.after()).toEqual(before);
    });

    if (reserved_for.startsWith("off")) test("nor off it, also while its cloud placement is pending", async () => {
      for (const more of [{}, { cloud_placement: "pending" as const, cloud_placement_token: "t" }]) {
        const s = await setupElsewhere(reserved_for, { owner_device_id: "kept", ...more });
        const before = await s.after();
        await expect(s.reconfigure({ target_device_id: "laptop" })).rejects.toThrow(why);
        await expect(s.reconfigure({ cloud_device_id: "home" })).rejects.toThrow(why);
        expect(await s.after()).toEqual(before);
      }
    });

    test("a cloud placement does not bring it there", async () => {
      const s = await setupElsewhere(reserved_for, { cloud_placement: "pending" });
      const before = await s.after();
      await expect(s.place()).rejects.toThrow(why);
      await expect(s.claimCheckout()).rejects.toThrow(why);
      expect(await s.after()).toEqual(before);
    });

    // Kept for its records it takes no new work, whoever names it (lib/recordsMachine); switched off it still starts one named for it.
    const keepsRecords = reserved_for.startsWith("records");
    test(`a new session with no machine yet ${keepsRecords ? "does not start there, also by name" : "still starts there by name"}`, async () => {
      const s = await setupElsewhere(reserved_for, { owner_device_id: undefined });
      if (keepsRecords) await expect(s.start()).rejects.toThrow("Kept is reserved for its records");
      else await s.start();
      expect((await s.after()).conv.owner_device_id).toBe(keepsRecords ? undefined : "kept");
    });

    test("a process that already runs there keeps its session, when no machine had it", async () => {
      for (const take of ["claimStarted", "register"] as const) {
        const s = await setupElsewhere(reserved_for, { owner_device_id: undefined });
        await s[take]();
        expect((await s.after()).conv.owner_device_id).toBe("kept");
      }
    });
  });
}

test("with no reservation each of them moves the session as before", async () => {
  for (const take of ["claimStarted", "register", "start", "place"] as const) {
    const s = await setupElsewhere(undefined);
    await s[take]();
    expect((await s.after()).conv.owner_device_id).toBe("kept");
  }
  for (const field of ["target_device_id", "cloud_device_id"]) {
    const s = await setupElsewhere(undefined);
    await s.reconfigure({ [field]: "kept" });
    expect((await s.after()).conv.owner_device_id).toBe("kept");
  }
});

test("a copy between two machines is refused when either end, or the machine the session is on, is held", async () => {
  for (const [reserved_for, name] of [["records, until lifted", "Kept is kept for its records"], ["off: account blocked", "Kept is switched off on purpose"], [undefined, null]] as const) {
    const on = async (owner_device_id: string | undefined, from: string[], to: string[], session_id = "s1") =>
      (await setupElsewhere(reserved_for, { owner_device_id })).t.query(api.moveRefusals.copyRefusal, { api_token: TOKEN, session_id, from_device_ids: from, to_device_ids: to });
    const refused = [
      await on("laptop", ["laptop"], ["kept"]),
      await on("kept", ["kept"], ["laptop"]),
      // Its files are still copied over, or read there, whoever has the session now.
      await on("kept", ["laptop"], ["kept"]),
      await on("laptop", ["kept"], ["laptop"]),
      await on("kept", ["home"], ["laptop"]),
      // A session this account has no conversation for.
      await on("laptop", ["laptop"], ["kept"], "unsynced"),
    ];
    // Kept for its records, its sessions may be copied off it: only what writes there is refused.
    const copies = reserved_for?.startsWith("records") ? [refused.splice(4, 1), refused.splice(3, 1), refused.splice(1, 1)].flat() : [];
    expect(copies.filter((r) => r !== null)).toEqual([]);
    for (const r of refused) name ? expect(r).toContain(name) : expect(r).toBeNull();
    expect(await on("laptop", ["laptop"], ["home"])).toBeNull();
    expect(await on(undefined, ["laptop"], ["unknown"])).toBeNull();
  }
  const s = await setupElsewhere(undefined);
  await expect(s.t.query(api.moveRefusals.copyRefusal, { session_id: "s1", from_device_ids: [], to_device_ids: [] })).rejects.toThrow("Authentication required");
});

// The runner waits up to ten minutes for a turn to end between taking a move and stopping the agent.
test("a hold set after a move began stops it before the agent is stopped and before a copy, in both directions", async () => {
  for (const [from, to] of [["laptop", "kept"], ["kept", "laptop"]] as const) for (const reserved_for of ["records, until lifted", "off: account blocked"]) {
    if (from === "kept" && reserved_for.startsWith("records")) continue;
    const s = await setupElsewhere(undefined, { owner_device_id: from });
    const migration_id = await s.t.run(async (ctx) => {
      const { rows } = await performCreateBatch(ctx, s.user, { conversation_ids: [s.conv], to_device_id: to });
      const id = (rows[0] as any).migration_id;
      expect((await performBeginSession(ctx, s.user, { migration_id: id, device_id: "laptop" })).ok).toBe(true);
      return id;
    });
    const me = { api_token: TOKEN, migration_id };
    const held = async () => (await s.t.query(api.sessionMigrations.sessionFacts, me))!.held;
    const reserve = (r: string | undefined) => s.t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").collect()).find((x) => x.device_id === "kept")!;
      await ctx.db.patch(d._id, { reserved_for: r });
    });
    const before = (await s.after()).commands;
    expect(await held()).toBeNull();
    await reserve(reserved_for);
    expect(await held()).toContain("Kept is ");
    for (const mode of ["idle", "force"] as const) await expect(s.t.mutation(api.sessionMigrations.enqueueQuiesce, { ...me, mode })).rejects.toThrow("Kept is ");
    await expect(s.t.mutation(api.sessionMigrations.reportSession, { ...me, status: "transferring" })).rejects.toThrow("Kept is ");
    // Progress before that is still taken, and nothing was asked of either machine.
    expect(await s.t.mutation(api.sessionMigrations.reportSession, { ...me, status: "waiting_idle" })).toMatchObject({ ok: true });
    expect((await s.after()).commands).toEqual(before);

    await reserve(undefined);
    await s.t.mutation(api.sessionMigrations.enqueueQuiesce, { ...me, mode: "force" });
    await s.t.mutation(api.sessionMigrations.reportSession, { ...me, status: "transferring" });
    expect((await s.after()).commands).toEqual([...before, "quiesce_session"]);
    // A copy already under way keeps reporting that it is alive; the change of owner refuses it at the end.
    await reserve(reserved_for);
    expect(await s.t.mutation(api.sessionMigrations.reportSession, { ...me, status: "transferring" })).toMatchObject({ ok: true });
    expect(await s.t.mutation(api.sessionMigrations.finishSession, { ...me, project_path: ROOT })).toMatchObject({ ok: false, reason: expect.stringContaining("Kept is ") });
  }
});

// The runner copies from the machine it was told at the begin, so that one going on hold must still count once the session is elsewhere.
test("a session that went to a third machine after its move began is neither stopped, copied nor taken over", async () => {
  for (const [from, to] of [["kept", "laptop"], ["laptop", "kept"]] as const) for (const reserved_for of ["records, until lifted", undefined]) {
    const s = await setupElsewhere(undefined, { owner_device_id: from });
    const migration_id = await s.t.run(async (ctx) => {
      const { rows } = await performCreateBatch(ctx, s.user, { conversation_ids: [s.conv], to_device_id: to });
      const id = (rows[0] as any).migration_id;
      expect((await performBeginSession(ctx, s.user, { migration_id: id, device_id: "laptop" })).ok).toBe(true);
      return id;
    });
    const me = { api_token: TOKEN, migration_id };
    const setOwner = (owner_device_id: string) => s.t.mutation(api.devices.setConversationOwner, { api_token: TOKEN, conversation_id: s.conv, owner_device_id });
    const held = async () => (await s.t.query(api.sessionMigrations.sessionFacts, me))!.held;
    expect(await held()).toBeNull();
    await setOwner("home");
    await s.t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").collect()).find((x) => x.device_id === "kept")!;
      await ctx.db.patch(d._id, { reserved_for });
    });
    const before = await s.after();
    const why = "it has changed machine since this move began";
    expect(await held()).toBe(why);
    for (const mode of ["idle", "force"] as const) await expect(s.t.mutation(api.sessionMigrations.enqueueQuiesce, { ...me, mode })).rejects.toThrow(why);
    await expect(s.t.mutation(api.sessionMigrations.reportSession, { ...me, status: "transferring" })).rejects.toThrow(why);
    expect(await s.t.mutation(api.sessionMigrations.finishSession, { ...me, project_path: ROOT })).toEqual({ ok: false, reason: why });
    if (to === "laptop") expect(await s.t.run((ctx) => performResumeWithoutSource(ctx, s.user, { migration_id, reason: "Kept cannot wake" }))).toEqual({ ok: false, reason: why });
    expect(await s.after()).toEqual(before);
    expect(before.conv.owner_device_id).toBe("home");

    // Back where it was, and nothing held: the move goes on.
    if (reserved_for) continue;
    await setOwner(from);
    expect(await held()).toBeNull();
  }
});

test("a resume in a terminal is told beforehand when the session has to stay where it is", async () => {
  for (const reserved_for of ["records, until lifted", "off: account blocked", undefined]) {
    const on = async (owner_device_id: string | undefined, device_id: string) => {
      const s = await setupElsewhere(reserved_for, { owner_device_id });
      return s.t.query(api.moveRefusals.resumeRefusal, { api_token: TOKEN, conversation_id: s.conv, device_id });
    };
    const leaving = await on("kept", "laptop");
    reserved_for?.startsWith("off") ? expect(leaving).toContain("Kept is ") : expect(leaving).toBeNull();
    for (const refused of [await on("laptop", "kept"), await on(undefined, "kept")]) {
      reserved_for ? expect(refused).toContain("Kept is ") : expect(refused).toBeNull();
    }
    expect(await on("kept", "kept")).toBeNull();
    expect(await on("home", "laptop")).toBeNull();
  }
});

test("a person given a session another account runs is told the same, for either machine", async () => {
  const OTHER = "assigned-person-token";
  for (const reserved_for of ["records, until lifted", "off: account blocked", undefined]) {
    const on = async (owner_device_id: string, assigned: boolean, device: { device_id: string; reserved_for?: string }) => {
      const s = await setupElsewhere(reserved_for, { owner_device_id });
      await s.t.run(async (ctx) => {
        const person = await ctx.db.insert("users", { name: "them" });
        await ctx.db.insert("api_tokens", { user_id: person, token_hash: await hashToken(OTHER), name: "cli", created_at: 1, last_used_at: 1 });
        await ctx.db.insert("devices", { user_id: person, label: "Theirs", platform: "darwin", last_seen: Date.now(), ...device });
        if (assigned) {
          await ctx.db.patch(s.conv, { owner_user_id: person });
          await ctx.db.insert("session_owners", { conversation_id: s.conv, user_id: person, added_by: s.user, added_at: 1 });
        }
      });
      const me = { api_token: OTHER, conversation_id: s.conv };
      expect((await s.t.query(api.devices.getConversationOwner, me))?.owner_device_id).toBe(assigned ? owner_device_id : undefined);
      return s.t.query(api.moveRefusals.resumeRefusal, { ...me, device_id: device.device_id });
    };
    const mine = { device_id: "theirs" };
    const [leaving, unread, arriving] = [await on("kept", true, mine), await on("kept", false, mine), await on("home", true, { ...mine, reserved_for })];
    if (reserved_for?.startsWith("records")) {
      expect([leaving, unread]).toEqual([null, null]);
      expect(arriving).toContain("Theirs is ");
    } else if (reserved_for) {
      expect(leaving).toContain("Kept is ");
      expect(unread).toContain("this machine is ");
      // What its person wrote on it is not for someone who may not read the session.
      expect(unread).not.toContain("account blocked");
      expect(leaving).toContain('(reserved as "off: account blocked")');
      expect(arriving).toContain("Theirs is ");
    } else expect([leaving, unread, arriving]).toEqual([null, null, null]);
    expect(await on("home", true, mine)).toBeNull();
  }
});

test("a queued move to the cloud ends when its session went to another laptop: that one is not stopped, and the old copy is not sent", async () => {
  const s = await setupElsewhere(undefined, { owner_device_id: "laptop" });
  const migration_id = await s.t.run(async (ctx) => {
    await ctx.db.insert("devices", { user_id: s.user, device_id: "desk", label: "Desk", platform: "darwin", last_seen: Date.now() });
    return ((await performCreateBatch(ctx, s.user, { conversation_ids: [s.conv], to_device_id: "home" })).rows[0] as any).migration_id;
  });
  await s.t.mutation(api.devices.setConversationOwner, { api_token: TOKEN, conversation_id: s.conv, owner_device_id: "desk" });
  const before = await s.after();
  expect(await s.t.run((ctx) => performBeginSession(ctx, s.user, { migration_id, device_id: "laptop" }))).toEqual({ ok: false, reason: expect.stringContaining("the session is on Desk now") });
  expect(await s.after()).toEqual(before);
  expect(before.conv).toMatchObject({ owner_device_id: "desk" });
  expect((await s.t.run((ctx) => ctx.db.get(migration_id)) as any).status).toBe("failed");
});

test("a cloud start is refused for the machine the session is on now, by its conversation", async () => {
  for (const reserved_for of ["records, until lifted", "off: account blocked", undefined]) {
    const ask = async (owner_device_id: string | undefined, device_ids: string[], from_device_id = "laptop", parked = true) => {
      const s = await setupElsewhere(reserved_for, { owner_device_id: "laptop", cloud_placement: "pending" });
      // It changed machine after the start read where it was parked.
      await s.t.run((ctx) => ctx.db.patch(s.conv, { owner_device_id, cloud_placement: parked ? "pending" : undefined }));
      return s.t.query(api.moveRefusals.placementRefusal, { api_token: TOKEN, conversation_id: s.conv, device_ids, from_device_id });
    };
    // An id its host has left (the session's own machine) does not hide the held one beside it.
    const leaving = await ask("kept", ["home"]);
    reserved_for?.startsWith("off") ? expect(leaving).toContain("Kept is ") : expect(leaving).toBeNull();
    for (const refused of [await ask("laptop", ["kept"]), await ask("home", ["home", "kept"])]) {
      reserved_for ? expect(refused).toContain("Kept is ") : expect(refused).toBeNull();
    }
    expect(await ask("laptop", ["home"])).toBeNull();
    // Already there, and has run.
    expect(await ask("kept", ["kept"], "laptop", false)).toBeNull();
    // Never run: parked there and not placed yet, or a new session named for it. That is new work, which only a machine kept for its records refuses.
    for (const fresh of [await ask("kept", ["kept"]), await ask(undefined, ["kept"])]) {
      reserved_for?.startsWith("records") ? expect(fresh).toContain("Kept is reserved for its records") : expect(fresh).toBeNull();
    }
    // Once parked the session names the host, so the machine that sends the checkout is asked about by itself.
    const sent = await ask("home", ["home"], "kept");
    reserved_for ? expect(sent).toContain("Kept is ") : expect(sent).toBeNull();
  }
});

// A cloud machine set up again has a new device id, and its old row can stay behind with the hold on it.
test("a hold on one device id of a cloud machine holds it under its other id, in both directions", async () => {
  const cloud_host = { managed_by: "laptop", instance_id: "i-1", provider: "aws" as const, state: "running" as const, images: [], logins_held: [], at: 1 };
  for (const reserved_for of ["records, until lifted", "off: account blocked", undefined]) {
    for (const [from, to] of [["again", "laptop"], ["laptop", "again"]] as const) {
      const s = await setupElsewhere(reserved_for, { owner_device_id: from });
      await s.t.run(async (ctx) => {
        const kept = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "kept")!;
        await ctx.db.patch(kept._id, { cloud_host });
        await ctx.db.insert("devices", { user_id: s.user, device_id: "again", label: "Again", platform: "linux", is_remote: true, last_seen: Date.now(), local_project_roots: [ROOT], cloud_host });
      });
      const plan = () => s.t.run((ctx) => performCreateBatch(ctx, s.user, { conversation_ids: [s.conv], to_device_id: to }));
      const me = { api_token: TOKEN, conversation_id: s.conv };
      const flip = () => s.t.mutation(api.devices.moveSessionToDevice, { ...me, owner_device_id: to, project_path: ROOT, resume: false });
      const claim = () => s.t.mutation(api.devices.claimConversation, { ...me, device_id: to });
      const copy = () => s.t.query(api.moveRefusals.copyRefusal, { api_token: TOKEN, session_id: "s1", from_device_ids: [from], to_device_ids: [to] });
      if (!reserved_for || (from === "again" && reserved_for.startsWith("records"))) {
        expect((await plan()).rows).toHaveLength(1);
        expect(await copy()).toBeNull();
        await flip();
        expect((await s.after()).conv.owner_device_id).toBe(to);
        continue;
      }
      const refused = await plan();
      expect(refused.rows).toEqual([]);
      expect(refused.skipped[0]!.reason).toContain("Kept is ");
      expect(await copy()).toContain("Kept is ");
      await expect(flip()).rejects.toThrow("Kept is ");
      expect(await claim()).toEqual({ ok: false, owner: from });

      // Planned before the hold began: it ends (records) or waits (off) before either machine is touched.
      const hold = (value: string | undefined) => s.t.run(async (ctx) => { const d = (await ctx.db.query("devices").collect()).find((x) => x.device_id === "kept")!; await ctx.db.patch(d._id, { reserved_for: value }); });
      await hold(undefined);
      const row = (await plan()).rows[0] as any;
      await hold(reserved_for);
      expect(await s.t.run((ctx) => performBeginSession(ctx, s.user, { migration_id: row.migration_id, device_id: row.executor_device_id }))).toMatchObject({ ok: false, reason: expect.stringContaining("Kept is ") });
      expect((await s.t.run((ctx) => ctx.db.get(row.migration_id)) as any).status).toBe(reserved_for.startsWith("off") ? "queued" : "failed");
      expect((await s.after()).conv.owner_device_id).toBe(from);
    }
  }
});

test("a start that names no machine never goes to a cloud machine held under its other id", async () => {
  const cloud_host = { managed_by: "laptop", instance_id: "i-1", provider: "aws" as const, state: "running" as const, images: [], logins_held: [], at: 1 };
  for (const reserved_for of ["records, until lifted", "off: account blocked", undefined]) {
    const t = convexTest(schema, allModules);
    const now = Date.now(), hourAgo = now - 60 * 60_000;
    const { user, conv } = await t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "me" });
      await ctx.db.insert("devices", { user_id: user, device_id: "laptop", label: "Laptop", platform: "linux", last_seen: hourAgo });
      await ctx.db.insert("devices", { user_id: user, device_id: "kept", label: "Kept", platform: "linux", is_remote: true, last_seen: hourAgo, reserved_for, cloud_host });
      await ctx.db.insert("devices", { user_id: user, device_id: "again", label: "Again", platform: "linux", is_remote: true, last_seen: now, local_project_roots: [ROOT], cloud_host });
      const conv = await ctx.db.insert("conversations", {
        user_id: user, session_id: "s1", owner_device_id: "laptop", agent_type: "claude_code", project_path: ROOT,
        status: "active", is_private: true, message_count: 1, started_at: now, updated_at: now,
      });
      return { user, conv };
    });
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: conv, agentType: "claude", projectPath: ROOT }));
    const after = await t.run(async (ctx) => ({
      owner: (await ctx.db.get(conv))!.owner_device_id,
      starts: (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "start_session").map((c) => c.target_device_id),
      queue: (await machinesOf(ctx, user, now)).filter((m) => canRun({ paths: [ROOT], pinned: null }, m.device)).map((m) => m.device.device_id),
      // With no other machine at all, still not that one.
      alone: pickOwnerDevice((await ctx.db.query("devices").collect()).filter((d) => d.device_id !== "laptop"), { projectPath: ROOT }, now),
    }));
    expect(after).toEqual(reserved_for ? { owner: "laptop", starts: ["laptop"], queue: [], alone: null } : { owner: "again", starts: ["again"], queue: ["again"], alone: "again" });
  }
});

test("a session no machine owns is sent by the freshest laptop that is not held", () => {
  const now = Date.now(), box = { device_id: "box", is_remote: true, last_seen: now - 3_600_000, label: "Box" }, free = { device_id: "free", last_seen: now - 1000, label: "Free" };
  const plan = (reserved_for: string | undefined, others: any[]) => planMigration({
    conversations: [{ _id: "legacy", session_id: "s", agent_type: "claude_code", status: "active" }], targetDeviceId: "box", now,
    devices: [{ device_id: "laptop", last_seen: now, label: "Laptop", reserved_for }, ...others, box],
  });
  expect(plan(undefined, [free]).rows[0]!.executor_device_id).toBe("laptop");
  for (const held of ["off: account blocked"]) {
    expect(plan(held, [free]).rows[0]!.executor_device_id).toBe("free");
    const none = plan(held, []);
    expect(none.rows).toEqual([]);
    expect(none.skipped[0]!.reason).toContain("no online local machine");
  }
});
