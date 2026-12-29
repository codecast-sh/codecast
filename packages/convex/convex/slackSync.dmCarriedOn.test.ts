// A mirrored direct message is read with one person's Slack token. When they no
// longer carry it, it passes only to someone Slack shows to be in it, who is on
// the team and turned their own direct messages on; else it stays paused
// (lib/slackPersonalAccess.ts).
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { APP_REMOVED_ERROR } from "./lib/slackOutbound";
import { endMembership } from "./lib/teamMembershipEnd";

const WS = "T0ACME";
const CHANNEL = "G1";
const SCOPES = "chat:write,files:read,im:read,im:history,mpim:read,mpim:history,reactions:write";
const OPTIONS = { threads: true, reactions: true, edits: true, files: true, bot_messages: false, system_messages: false, agent_lines: true, match_people_by_email: true };

const worlds: any[] = [];
/** Every scheduled call whose name matches, and that is due, has run. */
async function settled(t: any, name: RegExp) {
  for (let i = 0; i < 400; i++) {
    const jobs: any[] = await t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect());
    if (!jobs.some((j) => name.test(j.name) && j.scheduledTime <= Date.now() && ["pending", "inProgress"].includes(j.state.kind))) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("the scheduled calls did not finish");
}

type Dms = "on" | "off" | "never";
/** Ana's group conversation with Ben and Cam. Dan is on the team and not in it. */
async function world(dms: { ana?: Dms; ben?: Dms; cam?: Dms; dan?: Dms } = {}, limits: { documentsRead?: number; databaseQueries?: number } | false = false) {
  const t = convexTest({ schema: schema as any, modules: allModules as any, transactionLimits: limits });
  worlds.push(t);
  const ids: any = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme", features: { chat: true } });
    const people: Record<string, any> = {};
    for (const name of ["ana", "ben", "cam", "dan"]) {
      people[name] = await ctx.db.insert("users", { name, email: `${name}@example.com` });
      await ctx.db.insert("team_memberships", { user_id: people[name], team_id: team, role: name === "dan" ? "admin" : "member", joined_at: 1 });
    }
    const install = await ctx.db.insert("slack_installations", { workspace_id: WS, bot_user_id: "UBOT", bot_token: "bot-token", team_id: team, installed_by_user_id: people.dan, created_at: 1, updated_at: 1 });
    const tokens: Record<string, any> = {};
    for (const [name, setting] of Object.entries({ ana: "on", ben: "never", cam: "never", dan: "on", ...dms } as Record<string, Dms>)) {
      if (setting === "never") continue;
      const slack = `U${name.toUpperCase()}`;
      tokens[name] = await ctx.db.insert("slack_user_tokens", {
        installation_id: install, workspace_id: WS, user_id: people[name], slack_user_id: slack, token: `token-${slack}`, scopes: SCOPES,
        dm_sync: { enabled: setting === "on", window: "30d", enabled_at: 1 }, created_at: 1, updated_at: 1,
      });
    }
    const room = await ctx.db.insert("chat_channels", { team_id: team, name: CHANNEL, created_by: people.ana, created_at: 1, updated_at: 1 });
    for (const name of ["ana", "ben", "cam"]) await ctx.db.insert("chat_channel_members", { channel_id: room, user_id: people[name], added_by: people.ana, added_at: 1 });
    const link = await ctx.db.insert("slack_channel_links", {
      team_id: team, installation_id: install, workspace_id: WS, slack_channel_id: CHANNEL, slack_channel_private: true, chat_channel_id: room, kind: "dm", owner_user_id: people.ana,
      direction: "both", options: OPTIONS, since_ts: "1.0", created_by: people.ana, created_at: 1, updated_at: 1,
    });
    return { team, install, tokens, room, link, ...people };
  });
  const link = () => t.run(async (ctx: any) => await ctx.db.get(ids.link)) as Promise<any>;
  const patch = (id: any, fields: any) => t.run(async (ctx: any) => await ctx.db.patch(id, fields));
  const as = (who: string) => t.withIdentity({ subject: `${ids[who]}|session` } as any);
  const leave = async (opts: any = {}) => {
    await t.run(async (ctx: any) => { await endMembership({ ...ctx, runMutation: async () => undefined }, ids.ana, ids.team, ids.ana, opts); });
    await settled(t, /takeUpDms|revokeUserToken/);
  };
  let seq = 0;
  const line = (authed: string[]) => t.mutation(internal.slackSync.ingestEvent as any, {
    event_id: `Ev${++seq}`, workspace: WS, authed_users: authed, event: { type: "message", channel: CHANNEL, channel_type: "mpim", user: "UOUT", text: "hello", ts: `${10 + seq}.0` },
  }) as Promise<any>;
  const scan = (who: string) => t.mutation(internal.slackSync.commitDmLink as any, { token_id: ids.tokens[who], slack_channel_id: CHANNEL, member_slack_ids: [], since_ts: "1.0", window: "30d" });
  return { t, ids, link, patch, as, leave, line, scan };
}

let fetchSpy: any;
/** Slack, which shows the conversation to the tokens named and to nobody else. Returns who asked for it. */
const slackShowsTo = (...tokens: string[]) => {
  const asked: string[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: any, init: any) => {
    const token = String(init?.headers?.Authorization ?? "").replace("Bearer ", "");
    if (!String(url).endsWith("/conversations.info")) return Response.json({ ok: true });
    asked.push(token);
    return Response.json(tokens.includes(token) ? { ok: true, channel: { id: CHANNEL, is_mpim: true } } : { ok: false, error: "channel_not_found" });
  }) as any);
  return asked;
};
beforeEach(() => { slackShowsTo(); });
// A Slack call still queued would run in the next test file, against the real Slack or that file's stub.
afterEach(async () => {
  try { for (const t of worlds.splice(0)) await settled(t, /^slack/); }
  finally { fetchSpy?.mockRestore(); fetchSpy = undefined; }
});

describe("the person who carried a direct message leaves the team", () => {
  test("it passes to someone who stayed in it and has their direct messages on, asked with their own token", async () => {
    const w = await world({ ben: "on" });
    const asked = slackShowsTo("token-UBEN");
    await w.leave();
    expect(await w.link()).toMatchObject({ owner_user_id: w.ids.ben, paused: false });
    expect(asked).toEqual(["token-UBEN"]);
  });

  test("it stays paused when nobody who stayed has turned theirs on", async () => {
    const w = await world({ ben: "off" });
    const asked = slackShowsTo("token-UBEN", "token-UDAN");
    await w.leave();
    expect(await w.link()).toMatchObject({ owner_user_id: w.ids.ana, paused: true });
    // Dan's are on, and he was never in the conversation: nobody asks for him.
    expect(asked).toEqual([]);
  });

  test("it stays paused when Slack no longer shows it to the one who stayed", async () => {
    const w = await world({ ben: "on" });
    const asked = slackShowsTo();
    await w.leave();
    expect(asked).toEqual(["token-UBEN"]);
    expect(await w.link()).toMatchObject({ owner_user_id: w.ids.ana, paused: true });
  });

  test("a team that is deleted hands nothing on", async () => {
    const w = await world({ ben: "on" });
    const asked = slackShowsTo("token-UBEN");
    await w.as("dan").mutation(api.teams.deleteTeam as any, { team_id: w.ids.team, confirm_name: "Acme" });
    expect(asked).toEqual([]);
    expect((await w.link()).paused).toBe(true);
  });

  test("a later line passes it to someone it was delivered for, once their direct messages are on", async () => {
    const w = await world({ ben: "off" });
    slackShowsTo();
    await w.leave();
    expect(await w.line(["UBEN"])).toEqual({ status: "skipped" });
    expect((await w.link()).paused).toBe(true);
    await w.patch(w.ids.tokens.ben, { dm_sync: { enabled: true, window: "30d", enabled_at: 2 } });
    // Delivered for somebody else only: Ben is not shown to be in it.
    expect(await w.line(["UANA"])).toEqual({ status: "skipped" });
    expect((await w.line(["UBEN"])).status).toBe("queued");
    expect(await w.link()).toMatchObject({ owner_user_id: w.ids.ben, paused: false });
  });

  test("a later scan of someone in it passes it to them", async () => {
    const w = await world({ ben: "off" });
    slackShowsTo();
    await w.leave();
    await w.scan("ben");
    expect((await w.link()).paused).toBe(true);
    await w.patch(w.ids.tokens.ben, { dm_sync: { enabled: true, window: "30d", enabled_at: 2 } });
    await w.scan("ben");
    expect(await w.link()).toMatchObject({ owner_user_id: w.ids.ben, paused: false });
  });

  test("someone who left the team themselves takes nothing up", async () => {
    const w = await world({ ben: "on" });
    slackShowsTo("token-UBEN");
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === w.ids.ben) await ctx.db.delete(m._id); });
    await w.leave();
    await w.line(["UBEN"]);
    await w.scan("ben");
    expect(await w.link()).toMatchObject({ owner_user_id: w.ids.ana, paused: true });
  });
});

describe("a direct message nobody carries is not resumed", () => {
  const resume = (w: Awaited<ReturnType<typeof world>>) => w.as("dan").mutation(api.slackSync.updateLink, { link_id: w.ids.link, paused: false } as any);

  test("by hand, after its owner left or turned theirs off", async () => {
    const gone = await world();
    slackShowsTo();
    await gone.leave();
    await expect(resume(gone)).rejects.toThrow(/direct messages on/);
    expect((await gone.link()).paused).toBe(true);
    const off = await world({ ana: "off" });
    await off.patch(off.ids.link, { paused: true });
    await expect(resume(off)).rejects.toThrow(/direct messages on/);
    // One its owner still carries resumes as before.
    const kept = await world();
    await kept.patch(kept.ids.link, { paused: true });
    await resume(kept);
    expect((await kept.link()).paused).toBe(false);
  });

  test("by Slack opening the conversation again", async () => {
    const w = await world();
    slackShowsTo();
    await w.leave();
    await w.t.mutation(internal.slackSync.ingestEvent as any, { event_id: "EvOpen", workspace: WS, event: { type: "channel_unarchive", channel: CHANNEL } });
    expect((await w.link()).paused).toBe(true);
    // The reason it is paused for stays.
    await w.patch(w.ids.link, { last_error: "why" });
    await w.t.mutation(internal.slackSync.ingestEvent as any, { event_id: "EvOpen2", workspace: WS, event: { type: "channel_unarchive", channel: CHANNEL } });
    expect(await w.link()).toMatchObject({ paused: true, last_error: "why" });
  });

  test("by the app coming back, until its owner turns theirs on again", async () => {
    const w = await world();
    slackShowsTo();
    const event = { type: "app_uninstalled" };
    await w.t.mutation(internal.slackSync.ingestEvent as any, { event_id: "EvGone", workspace: WS, event });
    const back: any = await w.t.mutation(internal.slack.storeInstallation as any, { workspace_id: WS, workspace_name: "Acme", bot_user_id: "UBOT", bot_token: "bot-2", team_id: String(w.ids.team), installed_by: String(w.ids.dan) });
    expect(await w.link()).toMatchObject({ installation_id: back.id, paused: true, last_error: "Turn on your Slack direct messages again to carry on" });
    await w.t.mutation(internal.slack.storeUserToken as any, { workspace_id: WS, team_id: String(w.ids.team), user_id: String(w.ids.ana), slack_user_id: "UANA", token: "token-UANA", scopes: SCOPES });
    expect((await w.link()).paused).toBe(true);
    await w.as("ana").mutation(api.slackSync.setDmSync, { team_id: w.ids.team, enabled: true } as any);
    const link = await w.link();
    expect(link.paused).toBe(false);
    expect(link.last_error).toBeUndefined();
  });
});

describe("a direct message is read only while its owner has theirs on", () => {
  const install = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx: any) => ctx.runQuery(internal.slackSync.linkContext, { link_id: w.ids.link })).then((c: any) => c.install?.bot_token ?? null);

  test("nobody's token is handed out for an owner who turned theirs off, whatever the link says", async () => {
    const w = await world();
    expect(await install(w)).toBe("token-UANA");
    await w.patch(w.ids.tokens.ana, { dm_sync: { enabled: false, window: "30d", enabled_at: 1 } });
    expect(await install(w)).toBeNull();
  });

  test("an owner who disconnects and connects again only to post mirrors nothing until they turn theirs on", async () => {
    const w = await world();
    slackShowsTo();
    const revoked = { type: "tokens_revoked", tokens: { oauth: ["UANA"], bot: [] } };
    expect(await w.t.mutation(internal.slackSync.ingestEvent as any, { event_id: "EvOut", workspace: WS, event: revoked })).toEqual({ status: "tokens_revoked" });
    expect(await w.link()).toMatchObject({ paused: true, last_error: "Turn on your Slack direct messages again to carry on" });
    await w.t.mutation(internal.slack.storeUserToken as any, { workspace_id: WS, team_id: String(w.ids.team), user_id: String(w.ids.ana), slack_user_id: "UANA", token: "token-UANA", scopes: SCOPES });
    expect(await w.line(["UANA"])).toEqual({ status: "skipped" });
    // Even a link left running from before the pause existed hands out nothing.
    await w.patch(w.ids.link, { paused: undefined });
    expect(await install(w)).toBeNull();
    expect(await w.t.action(internal.slackCatchUp.catchUpLink as any, { link_id: w.ids.link })).toEqual({ status: "no_link" });
    expect(await w.t.run(async (ctx: any) => await ctx.db.query("chat_messages").collect())).toEqual([]);
    await w.as("ana").mutation(api.slackSync.setDmSync, { team_id: w.ids.team, enabled: true } as any);
    expect((await w.line(["UANA"])).status).toBe("queued");
    expect(await install(w)).toBe("token-UANA");
  });

  /** Twenty more people on the team, each with a token and two direct messages. */
  const many = async (w: Awaited<ReturnType<typeof world>>, link: any = {}) => {
    for (let i = 0; i < 20; i++) {
      await w.t.run(async (ctx: any) => {
        const user = await ctx.db.insert("users", { name: `p${i}` });
        await ctx.db.insert("team_memberships", { user_id: user, team_id: w.ids.team, role: "member", joined_at: 1 });
        const { _id: _t, _creationTime: _c, ...token } = await ctx.db.get(w.ids.tokens.ana);
        await ctx.db.insert("slack_user_tokens", { ...token, user_id: user, slack_user_id: `UP${i}` });
        const { _id: _l, _creationTime: _d, ...row } = await ctx.db.get(w.ids.link);
        for (let n = 0; n < (link.each ?? 2); n++) await ctx.db.insert("slack_channel_links", { ...row, ...link.row, owner_user_id: user, slack_channel_id: `DP${i}-${n}` });
      });
    }
  };

  // One person's token at a time would read every link again for each of them.
  for (const type of ["tokens_revoked", "app_uninstalled"]) {
    test(`many people going at once read the workspace's links once (${type})`, async () => {
      const w = await world({}, { documentsRead: 300 });
      const people = 20;
      await many(w);
      const oauth = ["UANA", ...Array.from({ length: people }, (_, i) => `UP${i}`)];
      await w.t.mutation(internal.slackSync.ingestEvent as any, { event_id: "EvMany", workspace: WS, event: { type, ...(type === "tokens_revoked" ? { tokens: { oauth, bot: [] } } : {}) } });
      const [links, tokens] = await w.t.run(async (ctx: any) => [await ctx.db.query("slack_channel_links").collect(), await ctx.db.query("slack_user_tokens").collect()]);
      expect(links.map((l: any) => l.paused)).toEqual(Array(1 + people * 2).fill(true));
      expect(tokens.map((x: any) => x.slack_user_id)).toEqual(type === "tokens_revoked" ? ["UDAN"] : []);
    });
  }

  test("deleting a team reads its links once, however many people go with it", async () => {
    const w = await world({}, { documentsRead: 6000 });
    await many(w, { each: 20 });
    await w.as("dan").mutation(api.teams.deleteTeam as any, { team_id: w.ids.team, confirm_name: "Acme" });
    const [links, tokens] = await w.t.run(async (ctx: any) => [await ctx.db.query("slack_channel_links").collect(), await ctx.db.query("slack_user_tokens").collect()]);
    expect(links.map((l: any) => l.paused)).toEqual(Array(401).fill(true));
    expect(tokens).toEqual([]);
  });

  test("a workspace connected again asks once about each person, however many direct messages they have", async () => {
    const w = await world({}, { databaseQueries: 400 });
    await many(w, { each: 10, row: { paused: true, last_error: APP_REMOVED_ERROR } });
    await w.t.run(async (ctx: any) => await ctx.db.delete(w.ids.install));
    await w.t.mutation(internal.slack.storeInstallation as any, { workspace_id: WS, workspace_name: "Acme", bot_user_id: "UBOT", bot_token: "bot-2", team_id: String(w.ids.team), installed_by: String(w.ids.dan) });
    const links: any[] = await w.t.run(async (ctx: any) => await ctx.db.query("slack_channel_links").collect());
    expect(links.filter((l) => l.paused)).toEqual([]);
  });

  test("a scan that ends after its person turned theirs off links nothing", async () => {
    const w = await world({ dan: "off" });
    const made = await w.t.mutation(internal.slackSync.commitDmLink as any, { token_id: w.ids.tokens.dan, slack_channel_id: "D9", member_slack_ids: ["UOUT"], since_ts: "1.0", window: "30d" });
    expect(made).toBeNull();
    expect(await w.t.run(async (ctx: any) => (await ctx.db.query("slack_channel_links").collect()).length)).toBe(1);
  });
});

describe("whoever takes a direct message up", () => {
  test("keeps it when an import on the token before theirs fails late", async () => {
    const w = await world({ ben: "on" });
    slackShowsTo("token-UBEN");
    await w.leave();
    await w.t.mutation(internal.slackSync.pauseLink as any, { link_id: w.ids.link, error: "Backfill failed: token_revoked", owner_user_id: w.ids.ana });
    expect(await w.link()).toMatchObject({ owner_user_id: w.ids.ben, paused: false });
    await w.t.mutation(internal.slackSync.pauseLink as any, { link_id: w.ids.link, error: "Backfill failed: token_revoked", owner_user_id: w.ids.ben });
    expect((await w.link()).paused).toBe(true);
  });

  test("has a seat in its room, also after leaving the team and coming back", async () => {
    const w = await world({ ben: "on" });
    slackShowsTo();
    const seats = () => w.t.run(async (ctx: any) => (await ctx.db.query("chat_channel_members").collect()).filter((m: any) => m.user_id === w.ids.ben).length);
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("chat_channel_members").collect()) if (m.user_id === w.ids.ben) await ctx.db.delete(m._id); });
    await w.leave();
    await w.scan("ben");
    expect((await w.link()).owner_user_id).toBe(w.ids.ben);
    expect(await seats()).toBe(1);
    await w.scan("ben");
    expect(await seats()).toBe(1);
  });
});

test("a direct message its owner still carries stays theirs, whoever else has theirs on", async () => {
  const w = await world({ ben: "on" });
  await w.scan("ben");
  expect((await w.line(["UBEN"])).status).toBe("queued");
  expect((await w.link()).owner_user_id).toBe(w.ids.ana);
});
