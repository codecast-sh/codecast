// A session moved to another account keeps what its team may read, and a
// teammate who sees only a summary can ask the person running it to read it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { performClaimDeviceAccount, performReparentSessionToDevice } from "./devices";
import { checkConversationAccess, teamReadLevel } from "./privacy";
import { hasGrantedSendAccess } from "./collab";

setDefaultTimeout(60_000);

async function world(opts: { ada?: string; bo?: string; conv?: Record<string, unknown> } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const team = await ctx.db.insert("teams", { name: "acme", created_at: now, invite_code: "u" } as any);
    const person = async (name: string, visibility?: string) => {
      const id = await ctx.db.insert("users", { name, emailVerificationTime: 1 } as any);
      await ctx.db.insert("team_memberships", { user_id: id, team_id: team, role: "member", joined_at: now, ...(visibility ? { visibility } : {}) } as any);
      return id;
    };
    const ada = await person("Ada", opts.ada);
    const bo = await person("Bo", opts.bo);
    const sam = await person("Sam");
    const out = await ctx.db.insert("users", { name: "Out" } as any);
    await ctx.db.insert("devices", { user_id: ada, device_id: "laptop", label: "MacBook", platform: "darwin", last_seen: 1 } as any);
    await ctx.db.insert("devices", { user_id: bo, device_id: "mini", label: "Bo mini", platform: "darwin", last_seen: now } as any);
    await ctx.db.insert("devices", { user_id: bo, device_id: "laptop", label: "MacBook", platform: "darwin", last_seen: now } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, owner_user_id: bo, team_id: team, is_private: false, agent_type: "claude_code", session_id: "9fadf3dd-9fa9-4e0d-9743-5971ae04fb59",
      owner_device_id: "laptop", project_path: "/w", title: "Release notes", started_at: now, updated_at: now, message_count: 1, status: "active", ...opts.conv,
    } as any);
    await ctx.db.insert("session_owners", { conversation_id: conv, user_id: bo, added_by: ada, added_at: now } as any);
    await ctx.db.insert("messages", { conversation_id: conv, message_uuid: "m1", role: "user", content: "the prompt", timestamp: now } as any);
    return { team, ada, bo, sam, out, conv };
  });
  const level = () => t.run(async (ctx) => teamReadLevel(ctx as any, (await ctx.db.get(ids.conv))! as any));
  const access = (who: any) => t.run(async (ctx) => checkConversationAccess(ctx as any, who, (await ctx.db.get(ids.conv))! as any));
  const as = (who: any) => t.withIdentity({ subject: `${who}|session` });
  const move = () => t.run((ctx) => performReparentSessionToDevice(ctx as any, ids.bo, { session_id: ids.conv, device_id: "mini" }));
  const claim = () => t.run((ctx) => performClaimDeviceAccount(ctx as any, ids.bo, { previousUserId: ids.ada, deviceId: "laptop" }));
  const ask = (who: any) => as(who).mutation(api.dispatch.dispatch, { action: "requestReadAccess", args: [String(ids.conv)], patches: { conversations: { [String(ids.conv)]: { read_request: "requested" } } } });
  const page = (who: any) => as(who).query(api.conversations.getConversationWithMeta, { conversation_id: ids.conv }) as Promise<any>;
  const requests = () => as(ids.bo).query(api.collab.collabRequests, { conversation_id: String(ids.conv) });
  const told = (who: any) => t.run(async (ctx) => (await ctx.db.query("notifications").collect()).filter((n: any) => String(n.recipient_user_id) === String(who)).map((n: any) => n.message));
  return { t, ...ids, level, access, as, move, claim, ask, page, requests, told };
}

describe("a session that changes accounts keeps its team's reading level", () => {
  for (const how of ["move", "claim"] as const) {
    test(`${how}: full stays full under a runner who shares summaries, for the person it came from too`, async () => {
      const w = await world({ bo: "summary" });
      expect(await w.access(w.sam)).toBe("team");
      await w[how]();
      const row = await w.t.run((ctx) => ctx.db.get(w.conv));
      expect(String(row!.user_id)).toBe(String(w.bo));
      expect(row!.team_visibility).toBe("full");
      expect(await w.access(w.sam)).toBe("team");
      expect(await w.access(w.ada)).not.toBe("denied");
    });
  }

  test("a summary stays a summary under a runner who shares in full", async () => {
    const w = await world({ ada: "summary" });
    await w.move();
    expect(await w.level()).toBe("summary");
    expect(await w.access(w.sam)).toBe("denied");
  });

  for (const how of ["move", "claim"] as const) for (const from of ["hidden", "activity"]) {
    test(`${how}: a session its team could not see (${from}) is not opened by a runner who shares in full`, async () => {
      const w = await world({ ada: from, bo: "full" });
      expect(await w.level()).toBe("none");
      await w[how]();
      const row = await w.t.run((ctx) => ctx.db.get(w.conv));
      expect(String(row!.user_id)).toBe(String(w.bo));
      expect(await w.level()).toBe("none");
      expect(await w.access(w.sam)).toBe("denied");
      expect(await w.access(w.bo)).toBe("owner");
    });
  }

  test("the same level writes nothing, a private session stays private, and a hidden runner still hides", async () => {
    const same = await world();
    await same.move();
    expect((await same.t.run((ctx) => ctx.db.get(same.conv)))!.team_visibility).toBeUndefined();

    const own = await world({ bo: "summary", conv: { is_private: true } });
    await own.move();
    expect(await own.level()).toBe("none");

    const hidden = await world({ bo: "hidden" });
    await hidden.move();
    expect(await hidden.level()).toBe("none");
    expect((await hidden.t.run((ctx) => ctx.db.get(hidden.conv)))!.team_visibility).toBeUndefined();
  });
});

describe("asking to read a session shared as a summary", () => {
  const summary = async () => {
    const w = await world({ bo: "summary", conv: {} });
    await w.t.run((ctx) => ctx.db.patch(w.conv, { user_id: w.bo }));
    return w;
  };

  test("asked once, approved, readable, never sendable, and Revoke closes it", async () => {
    const w = await summary();
    expect(await w.page(w.sam)).toMatchObject({ content_access: "summary", read_request: null });
    await w.ask(w.sam);
    await w.ask(w.sam);
    expect((await w.page(w.sam)).read_request).toBe("requested");
    expect(await w.told(w.bo)).toEqual(["Sam wants to read this session"]);

    const [request] = await w.requests();
    expect(request).toMatchObject({ status: "requested", wants: "read", grantee_name: "Sam" });
    await expect(w.as(w.sam).mutation(api.collab.decideSendAccess, { grant_id: request.grant_id, allow: true })).rejects.toThrow("Only the session owner");
    expect(await w.access(w.sam)).toBe("denied");

    await w.as(w.bo).mutation(api.collab.decideSendAccess, { grant_id: request.grant_id, allow: true });
    expect(await w.access(w.sam)).toBe("shared");
    expect((await w.page(w.sam)).content_access).toBeUndefined();
    expect(await w.told(w.sam)).toEqual(['Bo let you read "Release notes"']);
    expect(await w.t.run((ctx) => hasGrantedSendAccess(ctx as any, w.conv, w.sam))).toBe(false);
    expect(await w.as(w.sam).query(api.collab.mySendAccess, { conversation_id: String(w.conv) })).toEqual({ level: "shared" });

    await w.as(w.bo).mutation(api.collab.revokeSendAccess, { grant_id: request.grant_id });
    expect(await w.access(w.sam)).toBe("denied");
  });

  test("a no shows, and can be asked again", async () => {
    const w = await summary();
    await w.ask(w.sam);
    const [request] = await w.requests();
    await w.as(w.bo).mutation(api.collab.decideSendAccess, { grant_id: request.grant_id, allow: false });
    expect(await w.page(w.sam)).toMatchObject({ content_access: "summary", read_request: "denied" });
    await w.ask(w.sam);
    expect((await w.page(w.sam)).read_request).toBe("requested");
  });

  test("a reader turned down for sending keeps reading, and the runner can still revoke it", async () => {
    const w = await summary();
    await w.ask(w.sam);
    const [request] = await w.requests();
    const decide = (allow: boolean) => w.as(w.bo).mutation(api.collab.decideSendAccess, { grant_id: request.grant_id, allow });
    await decide(true);
    await w.as(w.sam).mutation(api.collab.requestSendAccess, { conversation_id: String(w.conv) });
    expect((await w.requests())[0].wants).toBeUndefined();
    await decide(false);
    expect(await w.access(w.sam)).toBe("shared");
    expect(await w.t.run((ctx) => hasGrantedSendAccess(ctx as any, w.conv, w.sam))).toBe(false);
    expect(await w.requests()).toMatchObject([{ status: "granted", wants: "read" }]);
  });

  test("nobody outside the team can ask, and a grant ends when its reader leaves the team", async () => {
    const w = await summary();
    await w.ask(w.out).catch(() => {});
    expect(await w.requests()).toEqual([]);
    await w.ask(w.sam);
    const [request] = await w.requests();
    await w.as(w.bo).mutation(api.collab.decideSendAccess, { grant_id: request.grant_id, allow: true });
    await w.t.run(async (ctx) => {
      const m = (await ctx.db.query("team_memberships").collect()).find((m) => String(m.user_id) === String(w.sam))!;
      await ctx.db.delete(m._id);
    });
    expect(await w.access(w.sam)).toBe("denied");
  });

  for (const how of ["move", "claim"] as const) {
    test(`${how}: a waiting request goes to the new runner, who answers and revokes it`, async () => {
      const w = await world({ ada: "summary", bo: "summary" });
      await w.ask(w.sam);
      expect(await w.told(w.bo)).toEqual([]);
      await w[how]();
      expect(await w.told(w.bo)).toContain("Sam wants to read this session");
      const [r] = await w.requests();
      const seen = { wants: "read" as const, updated_at: r.updated_at };
      await expect(w.as(w.ada).mutation(api.collab.decideSendAccess, { grant_id: r.grant_id, allow: true, seen })).rejects.toThrow("Only the session owner");
      await w.as(w.bo).mutation(api.collab.decideSendAccess, { grant_id: r.grant_id, allow: true, seen });
      expect(await w.access(w.sam)).toBe("shared");
      await expect(w.as(w.ada).mutation(api.collab.revokeSendAccess, { grant_id: r.grant_id })).rejects.toThrow("Only the session owner");
      await w.as(w.bo).mutation(api.collab.revokeSendAccess, { grant_id: r.grant_id });
      expect(await w.access(w.sam)).toBe("denied");
    });
  }

  test("an answer to a request that became another one is refused", async () => {
    const w = await summary();
    await w.ask(w.sam);
    const [read] = await w.requests();
    const seen = { wants: "read" as const, updated_at: read.updated_at };
    const answer = (allow: boolean) => w.as(w.bo).mutation(api.collab.decideSendAccess, { grant_id: read.grant_id, allow, seen });
    await answer(true);
    await expect(answer(true)).rejects.toThrow("This request changed");
    await w.as(w.sam).mutation(api.collab.requestSendAccess, { conversation_id: String(w.conv) });
    await expect(answer(true)).rejects.toThrow("This request changed");
    await expect(answer(false)).rejects.toThrow("This request changed");
    expect(await w.t.run((ctx) => hasGrantedSendAccess(ctx as any, w.conv, w.sam))).toBe(false);
    expect((await w.requests())[0].status).toBe("requested");
  });
});
