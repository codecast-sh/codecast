import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { enqueueStartSession } from "./lib/startQueue";
import { performRegisterManagedSession } from "./managedSessions";
import { claimPendingMessageForDaemon } from "./pendingMessages";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(30_000);

// A machine kept for its records, or switched off on purpose, keeps its
// sessions. Besides a move by a person (devices.heldMoves.test.ts), a daemon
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

for (const [reserved_for, why] of [["records, until lifted", "Kept is kept for its records"], ["off: account blocked", "Kept is switched off on purpose"]] as const) {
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
  for (const other of ["Union CI", undefined]) {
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
