// A person's own Slack token and direct message mirror serve a team only while
// the person is on it (lib/slackPersonalAccess.ts).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { internal } from "./_generated/api";
import { endMembership } from "./lib/teamMembershipEnd";
import { slackLinksWithSendAuth } from "./lib/slackOutbound";

const WS = "T0ACME";
const SCOPES = "chat:write,im:read,im:history,mpim:read,mpim:history,reactions:write";
const OPTIONS = { threads: true, reactions: true, edits: true, files: true, bot_messages: false, system_messages: false, agent_lines: true, match_people_by_email: true };

async function world() {
  const t = convexTest(schema as any, allModules as any);
  const ids: any = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme", features: { chat: true } });
    const elsewhere = await ctx.db.insert("teams", { name: "Elsewhere", created_at: 1, invite_code: "elsewhere" });
    const person = async (name: string, teams: any[]) => {
      const id = await ctx.db.insert("users", { name, email: `${name}@example.com` });
      for (const team_id of teams) await ctx.db.insert("team_memberships", { user_id: id, team_id, role: "member", joined_at: 1 });
      return id;
    };
    const ana = await person("ana", [team, elsewhere]);
    const ben = await person("ben", [team]);
    const installOf = (team_id: any, workspace_id: string) => ctx.db.insert("slack_installations", { workspace_id, bot_user_id: "UBOT", bot_token: "bot-token", team_id, installed_by_user_id: ben, created_at: 1, updated_at: 1 });
    const install = await installOf(team, WS);
    const otherInstall = await installOf(elsewhere, "T0OTHER");
    const token = (user_id: any, slack: string, installation_id: any, workspace_id: string) => ctx.db.insert("slack_user_tokens", {
      installation_id, workspace_id, user_id, slack_user_id: slack, token: `token-${slack}`, scopes: SCOPES,
      dm_sync: { enabled: true, window: "30d", enabled_at: 1 }, created_at: 1, updated_at: 1,
    });
    const link = async (channel: string, fields: any) => {
      const chat = await ctx.db.insert("chat_channels", { team_id: team, name: channel, created_by: ben, created_at: 1, updated_at: 1 });
      return await ctx.db.insert("slack_channel_links", { team_id: team, installation_id: install, workspace_id: WS, slack_channel_id: channel, chat_channel_id: chat, direction: "both", options: OPTIONS, since_ts: "1.0", created_by: ben, created_at: 1, updated_at: 1, ...fields });
    };
    return {
      team, ana, ben, install, otherInstall,
      anaToken: await token(ana, "UANA", install, WS), benToken: await token(ben, "UBEN", install, WS), anaElsewhere: await token(ana, "UANA2", otherInstall, "T0OTHER"),
      anaDm: await link("D1", { kind: "dm", owner_user_id: ana }), benDm: await link("D2", { kind: "dm", owner_user_id: ben }), channel: await link("C1", { created_by: ana }),
    };
  });
  const get = (id: any) => t.run(async (ctx: any) => await ctx.db.get(id)) as Promise<any>;
  const scheduled = async (name: string) => (await t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect()) as any[]).filter((f) => f.name.replace(/\.js/, "").endsWith(name));
  const dropRowOnly = () => t.run(async (ctx: any) => {
    const row = (await ctx.db.query("team_memberships").collect()).find((m: any) => m.user_id === ids.ana && m.team_id === ids.team);
    await ctx.db.delete(row._id);
  });
  return { t, ids, get, scheduled, dropRowOnly };
}

let fetchSpy: any;
const slackAnswers = (body: any) => {
  const seen: any[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: any, init: any) => { seen.push([String(url), init?.headers?.Authorization]); return Response.json(body); }) as any);
  return seen;
};
afterEach(() => { fetchSpy?.mockRestore(); fetchSpy = undefined; });

describe("leaving a team", () => {
  test("forgets the person's Slack token for that team, asks Slack to revoke it and pauses their mirrored messages", async () => {
    const w = await world();
    slackAnswers({ ok: true });
    await w.t.run(async (ctx: any) => { await endMembership({ ...ctx, runMutation: async () => undefined }, w.ids.ana, w.ids.team, w.ids.ben); });
    expect(await w.get(w.ids.anaToken)).toBeNull();
    expect((await w.get(w.ids.anaDm)).paused).toBe(true);
    expect((await w.scheduled("slack:revokeUserToken")).map((f) => f.args[0])).toEqual([{ token: "token-UANA" }]);
    // Everyone else's, the shared channel and the person's other team are as they were.
    expect(await w.get(w.ids.benToken)).not.toBeNull();
    expect(await w.get(w.ids.anaElsewhere)).not.toBeNull();
    expect((await w.get(w.ids.benDm)).paused).toBeUndefined();
    expect((await w.get(w.ids.channel)).paused).toBeUndefined();
  });

  test("the revoke goes to Slack with that token, and only a passing failure is tried again", async () => {
    const w = await world();
    const seen = slackAnswers({ ok: true });
    await w.t.action((internal as any).slack.revokeUserToken, { token: "token-UANA" });
    expect(seen).toEqual([["https://slack.com/api/auth.revoke", "Bearer token-UANA"]]);
    fetchSpy.mockRestore();
    slackAnswers({ ok: false, error: "invalid_auth" });
    await w.t.action((internal as any).slack.revokeUserToken, { token: "token-UANA" });
    expect(await w.scheduled("slack:revokeUserToken")).toHaveLength(0);
    fetchSpy.mockRestore();
    slackAnswers({ ok: false, error: "ratelimited" });
    await w.t.action((internal as any).slack.revokeUserToken, { token: "token-UANA" });
    expect((await w.scheduled("slack:revokeUserToken")).map((f) => f.args[0].attempt)).toEqual([1]);
  });
});

describe("a token left over from a membership that ended before", () => {
  test("scans and adopts no direct messages", async () => {
    const w = await world();
    expect(await w.t.query(internal.slackSync.dmScanContext as any, { token_id: w.ids.anaToken })).not.toBeNull();
    await w.dropRowOnly();
    expect(await w.t.query(internal.slackSync.dmScanContext as any, { token_id: w.ids.anaToken })).toBeNull();
    expect(await w.t.mutation(internal.slackSync.commitDmLink as any, { token_id: w.ids.anaToken, slack_channel_id: "D9", member_slack_ids: ["UBEN"], since_ts: "1.0", window: "30d" })).toBeNull();
    const event = { type: "message", channel: "D9", channel_type: "im", user: "UBEN", text: "hello", ts: "5.0" };
    expect(await w.t.mutation(internal.slackSync.ingestEvent as any, { event_id: "Ev1", workspace: WS, event, authed_users: ["UANA"] })).toEqual({ status: "no_link" });
    expect(await w.t.mutation(internal.slackSync.ingestEvent as any, { event_id: "Ev2", workspace: WS, event, authed_users: ["UBEN"] })).toEqual({ status: "adopting" });
  });

  test("sends nothing as the person", async () => {
    const w = await world();
    const auth = () => w.t.run(async (ctx: any) => (await slackLinksWithSendAuth(ctx, [await ctx.db.get(w.ids.anaDm)], w.ids.ana) as any)[0].viewer_slack_auth) as Promise<any>;
    const before = await auth();
    await w.dropRowOnly();
    expect(await auth()).not.toEqual(before);
  });

  test("a sign in that finishes after the person left stores no token", async () => {
    const w = await world();
    await w.dropRowOnly();
    const out = await w.t.mutation(internal.slack.storeUserToken as any, { workspace_id: WS, team_id: String(w.ids.team), user_id: String(w.ids.ana), slack_user_id: "UANA", token: "newer", scopes: SCOPES });
    expect(out).toEqual({ ok: false, error: "not_a_member" });
    expect((await w.get(w.ids.anaToken)).token).toBe("token-UANA");
  });
});
