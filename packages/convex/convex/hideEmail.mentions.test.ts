// A person who hides their address answers to a handle built from their name and the end of their id, so a mention of
// them still resolves and notifies from every composer. The part before the @ never resolves.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { memberHandle, matchHandle } from "@codecast/shared/chat";
import { resolveChatMentions, resolveMentions, teamRoster } from "./lib/mentionResolve";
import { resolveAssigneeStr } from "./tasks";
import { resolveTextRecipient } from "./channels/textRail";

async function world(hide: boolean) {
  const w = await hideWorld(hide);
  const extra = await w.t.run(async (ctx) => {
    await ctx.db.patch(w.mia, { name: "Mia Cole" } as any);
    const devin = await ctx.db.insert("users", { name: "Devin", email: "devin@example.dev" } as any);
    await ctx.db.insert("team_memberships", { user_id: devin, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.patch(w.team, { features: { chat: true } } as any);
    const channel = await ctx.db.insert("chat_channels", { team_id: w.team, name: "general", created_by: w.max, created_at: 1 } as any);
    const handle = memberHandle((await ctx.db.get(w.mia)) as any);
    return { devin, channel, handle };
  });
  return { ...w, ...extra };
}

describe("the roster a composer builds handles from", () => {
  test("says who hides, so the web builds the same handle the server resolves", async () => {
    const w = await world(true);
    const rows: any[] = await w.as(w.max).query(api.teams.getTeamMembers, { team_id: w.team });
    const by = (id: unknown) => rows.find((r) => String(r._id) === String(id));
    expect(by(w.mia)?.hide_email).toBe(true);
    expect(by(w.devin)?.hide_email).toBeUndefined();
  });
});

describe("the handle of a person who hides", () => {
  test("is their name and the end of their id, never the part before the @", async () => {
    const w = await world(true);
    expect(w.handle).toMatch(/^mia-cole-[a-z0-9]{6}$/);
    expect(w.handle!.length).toBeLessThanOrEqual(39);
    expect(w.handle).not.toMatch(/mia\.cole|example/);
    const roster = await w.t.run(async (ctx) => (await teamRoster(ctx as any, w.team)).map((u) => ({ _id: String(u._id), name: u.name, email: u.email, github_username: u.github_username, hide_email: u.hide_email })));
    expect(matchHandle(roster, "mia.cole")).toBe(null);
    expect(matchHandle(roster, "mia")).toBe(null);
  });
  test("a person who shows theirs is unchanged", async () => {
    const w = await world(false);
    const devin = await w.t.run(async (ctx) => memberHandle((await ctx.db.get(w.devin)) as any));
    expect(devin).toBe("devin");
  });
});

{
  const hide = true;
  describe("a mention of Mia, who hides her address", () => {
    const handle = (w: Awaited<ReturnType<typeof world>>) => w.handle!;
    test("chat: the line names her, notifies her once", async () => {
      const w = await world(hide);
      const sent: any = await w.as(w.max).mutation(api.chat.sendMessage, { channel_id: w.channel, content: `can you look @${handle(w)}` });
      expect(sent.mentioned).toBe(1);
      const row: any = await w.t.run(async (ctx) => ctx.db.get(sent.message_id));
      expect(row.mentions.map(String)).toEqual([String(w.mia)]);
    });
    test("comments and docs resolve her, so does a chat line's whole mention set", async () => {
      const w = await world(hide);
      const [users, chat] = await w.t.run(async (ctx) => [
        (await resolveMentions(ctx as any, w.team, `hi @${handle(w)}`, w.max as any)).map(String),
        (await resolveChatMentions(ctx as any, w.team, `hi @${handle(w)}`, w.max as any)).users.map(String),
      ]);
      expect(users).toEqual([String(w.mia)]);
      expect(chat).toEqual([String(w.mia)]);
    });
    test("tasks: assigning to her handle reaches her", async () => {
      const w = await world(hide);
      const id = await w.t.run(async (ctx) => resolveAssigneeStr(ctx as any, `@${handle(w)}`, w.max as any, { team_id: w.team }));
      expect(String(id)).toBe(String(w.mia));
    });
    test("text rail: a teammate's handle finds her and answers with the handle", async () => {
      const w = await world(hide);
      const r: any = await w.t.run(async (ctx) => resolveTextRecipient(ctx as any, w.max as any, `@${handle(w)}`));
      expect(String(r.userId)).toBe(String(w.mia));
      expect(r.handle).toBe(handle(w));
    });
    test("Slack: the handle a mapped teammate answers to is that handle", async () => {
      const w = await world(hide);
      const handles: Record<string, string | null> = await w.t.query((internal as any).slackSync.teammateHandles, { user_ids: [w.mia] });
      expect(handles[String(w.mia)]).toBe(w.handle);
    });
    test("the people list offers the handle a send honours", async () => {
      const w = await world(hide);
      const answer: any = await w.as(w.max).query((api as any).chat.listPeople, {});
      const mia = answer.people.find((p: any) => String(p._id) === String(w.mia));
      expect(mia.handle).toBe(w.handle);
      expect(JSON.stringify(answer)).not.toContain(MIA);
    });
  });
}
