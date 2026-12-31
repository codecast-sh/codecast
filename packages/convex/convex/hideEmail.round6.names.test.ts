// #602 round 6: a person whose display name is her address (or the part before the @) when she turns the setting on has it
// replaced then, so nothing that reads the raw name needs a mask, and nobody finds her by a part of an address that is no
// longer anywhere. The probes run with the switch turned on through the real mutation.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(120_000);
const now = Date.now();
const LEAK = /mia\.cole/i;
const q = (c: any, ref: any, a: any) => c.query(ref, a).catch((e: any) => `ERR ${String(e.message).slice(0, 200)}`);
const m = (c: any, ref: any, a: any) => c.mutation(ref, a).catch((e: any) => `ERR ${String(e.message).slice(0, 200)}`);

async function world(name: string | undefined) {
  const w = await hideWorld(false);
  await w.t.run((c: any) => c.db.patch(w.mia, { name, github_id: "77" }));
  await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  return w;
}

for (const nm of [MIA, "mia.cole"]) {
  test(`the readers of the raw name give none of it back, name ${nm}`, async () => {
    const w = await world(nm);
    expect((await w.t.run((c: any) => c.db.get(w.mia))).name).toBe("Teammate");
    const ids = await w.t.run(async (c: any) => {
      await c.db.patch(w.team, { features: { calls: true, org: true, chat: true, line: true, artifacts: true } });
      const conv = await c.db.insert("conversations", { user_id: w.mia, team_id: w.team, session_id: "s1", short_id: "miasess", started_at: 1, updated_at: now, message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code", workspace: `team:${w.team}` });
      const msg = await c.db.insert("messages", { conversation_id: conv, role: "user", content: "hi", timestamp: now });
      await c.db.insert("notifications", { recipient_user_id: w.max, type: "mention", actor_user_id: w.mia, message: "mentioned you", read: false, created_at: now, conversation_id: conv });
      await c.db.insert("team_join_requests", { team_id: w.team, user_id: w.mia, status: "pending", created_at: now } as any);
      return { conv, msg };
    });
    const answers = {
      notifications: await q(w.as(w.max), api.notifications.list, {}),
      message: await q(w.as(w.max), api.messages.webGet, { id: String(ids.msg) }),
      conversation: await q(w.as(w.max), api.conversations.webGet, { id: String(ids.conv) }),
      byGithub: await q(w.as(w.max), api.teams.getUserByGithubId, { github_id: "77" }),
      requests: await q(w.as(w.ada), api.teamDiscovery.pendingRequests, { team_id: w.team }),
      recent: await q(w.as(w.max), (api as any).conversations.listRecentSessions, {}),
    };
    for (const [k, v] of Object.entries(answers)) expect([k, JSON.stringify(v)]).toEqual([k, expect.not.stringMatching(LEAK)]);
    expect(JSON.stringify(answers.requests)).toContain("Teammate");
  });

  test(`nobody finds her by a part of the address she hides, name ${nm}`, async () => {
    const w = await world(nm);
    const conv = await w.t.run((c: any) => c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s1", short_id: "maxsess", started_at: 1, updated_at: now, message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code", workspace: `team:${w.team}` }));
    const tok: any = await w.as(w.max).mutation(api.apiTokens.createToken, { name: "t" });
    const api_token = typeof tok === "string" ? tok : tok.token ?? tok.api_token;
    const local = MIA.split("@")[0];
    const parts = [...Array.from({ length: local.length }, (_, i) => local.slice(0, i + 1)), "le@exam", "cole", "example"];
    for (const part of parts) {
      const task: any = await m(w.as(w.max), api.tasks.create, { api_token, title: "t " + part, assignee: part, team_id: w.team });
      const row = typeof task === "string" ? null : task;
      expect([part, JSON.stringify(row ?? "")]).toEqual([part, expect.not.stringContaining(String(w.mia))]);
      const owner = await m(w.as(w.max), api.sessionOwnership.addSessionOwner, { session_id: "maxsess", owner: part });
      expect([part, JSON.stringify(owner)]).toEqual([part, expect.not.stringContaining(String(w.mia))]);
      const feed: any = await q(w.as(w.max), api.conversations.feedForCLI, { api_token, member_name: part, limit: 5 });
      expect([part, JSON.stringify(feed)]).toEqual([part, expect.not.stringContaining("miasess")]);
    }
    const owners = await w.t.run((c: any) => c.db.get(conv));
    expect(JSON.stringify(owners)).not.toContain(String(w.mia));
  });
}

test("a name that is a name is still found by its parts after she hides her address", async () => {
  const w = await world("Mia Cole");
  const tok: any = await w.as(w.max).mutation(api.apiTokens.createToken, { name: "t" });
  const api_token = typeof tok === "string" ? tok : tok.token ?? tok.api_token;
  const task: any = await m(w.as(w.max), api.tasks.create, { api_token, title: "by name", assignee: "Mia Cole", team_id: w.team });
  expect(JSON.stringify(task)).not.toMatch(/^"?ERR/);
});

test("the team read key and the priorities list name her by the stored name", async () => {
  const w = await world(MIA);
  const now2 = Date.now();
  await w.t.run(async (c: any) => {
    await c.db.insert("priorities", { user_id: w.mia, workspace: `team:${w.team}`, title: "P", status: "active", short_id: "pr-1", created_at: now2, updated_at: now2 } as any).catch(() => null);
  });
  for (const ws of [undefined, `team:${w.team}`, "all"]) {
    const read = await w.as(w.max).query((api as any).priorities.list, ws ? { workspace: ws } : {}).catch((e: any) => String(e.message));
    expect(JSON.stringify(read)).not.toMatch(LEAK);
  }
  expect(JSON.stringify(await w.t.query((internal as any).meetingBotsPresence.announcementFor, {}).catch((e: any) => String(e.message)))).not.toMatch(LEAK);
});
