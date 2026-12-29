// A session's pull request line, for each person who can open the session: the pull request's team reads it, on every
// answer that carries it.
import { describe, expect, jest, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { collectInboxSessionsByIds } from "./conversations";
import { projectAction } from "./syncLog";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { prStatusFor, stampPrStatus } from "./lib/access";
import { refreshConversationPrStatus } from "./prShepherd";

const NOW = Date.UTC(2026, 9, 29, 12);

/** Ann's session is shared with the Sample team; its pull request belongs to `prTeam`, where only Ann and Cy are. */
async function world(o: { withTeam?: boolean; annIn?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = (name: string) => ctx.db.insert("users", { name, email: `${name}@acme.dev` } as any);
    const [ann, bo, cy] = [await user("ann"), await user("bo"), await user("cy")];
    const team = await ctx.db.insert("teams", { name: "Sample", created_at: 1 } as any);
    const prTeam = await ctx.db.insert("teams", { name: "Other sample", created_at: 1 } as any);
    const join = (team_id: Id<"teams">, user_id: Id<"users">) => ctx.db.insert("team_memberships", { team_id, user_id, role: "member", visibility: "full", joined_at: 1 } as any);
    for (const u of [ann, bo, cy]) { await join(team, u); await ctx.db.patch(u, { team_id: team, active_team_id: team } as any); }
    if (o.annIn !== false) await join(prTeam, ann);
    const cyIn = await join(prTeam, cy);
    const conv = await ctx.db.insert("conversations", {
      user_id: ann, agent_type: "claude_code", session_id: "s1", short_id: "jx7smpl", title: "Sample session", started_at: NOW, updated_at: NOW, message_count: 1,
      status: "active", team_id: team, is_private: false, team_visibility: "full", share_token: "link-token", is_favorite: true,
    } as any);
    const pr = await ctx.db.insert("pull_requests", {
      team_id: prTeam, github_pr_id: 1, repository: "acme/other", number: 7, title: "Sample change", body: "", state: "open", author_github_username: "ann",
      linked_session_ids: [conv], shepherd_conversation_id: conv, created_at: NOW, updated_at: NOW,
    } as any);
    await refreshConversationPrStatus(ctx as any, conv);
    if (o.withTeam === false) await ctx.db.patch(conv, { pr_status: { ...(await ctx.db.get(conv))!.pr_status!, team_id: undefined } });
    const message = await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: "p1", timestamp: NOW } as any);
    await ctx.db.insert("user_sends", { user_id: ann, team_id: team, conversation_id: conv, message_id: message, timestamp: NOW, words: 1, text: "p1", clipped: false } as any);
    return { ann, bo, cy, team, prTeam, conv, pr, cyIn };
  });
  return { t, ...ids, as: (u: Id<"users">) => t.withIdentity({ subject: `${u}|session` }) };
}
type World = Awaited<ReturnType<typeof world>>;

/** Every answer that carries the line, as `u` gets it. */
const READS: Record<string, (w: World, u: Id<"users">) => Promise<any>> = {
  getConversation: async (w, u) => (await w.as(u).query(api.conversations.getConversation, { conversation_id: w.conv }))!,
  getConversationWithMeta: async (w, u) => (await w.as(u).query(api.conversations.getConversationWithMeta, { conversation_id: w.conv }))!,
  getConversationPublic: async (w, u) => (await w.as(u).query(api.conversations.getConversationPublic, { conversation_id: w.conv })).conversation!,
};
const day = async (w: World, u: Id<"users">) => (await w.as(u).query(api.userSends.teamDay, { team_id: w.team, date: "2026-10-29", timezone: "UTC" }))!.rows[0] as any;
const shown = expect.objectContaining({ repository: "acme/other", number: 7, title: "Sample change" });

describe("a session's pull request line", () => {
  for (const [name, read] of Object.entries(READS)) {
    test(`${name} answers each reader by the pull request's team`, async () => {
      const w = await world();
      expect((await read(w, w.ann)).pr_status).toEqual(shown);
      expect((await read(w, w.cy)).pr_status).toEqual(shown);
      const bo = await read(w, w.bo);
      expect(bo.title).toBe("Sample session");
      expect(bo.pr_status).toBeNull();
      expect(JSON.stringify(bo)).not.toMatch(/Sample change|acme\/other/);
      // It follows the team as it is now.
      await w.t.run((ctx) => ctx.db.delete(w.cyIn));
      expect((await read(w, w.cy)).pr_status).toBeNull();
    });
  }

  test("a personal session, shared after it was bound and then moved to the pull request's team", async () => {
    const w = await world();
    const share = (patch: Record<string, unknown>) => w.t.run(async (ctx) => { await patchConversationVisibility(ctx as any, (await ctx.db.get(w.conv))!, patch as any); });
    const lines = async (read: (typeof READS)[string]) => {
      const of = async (u: Id<"users">) => { const c = await read(w, u).catch(() => null); return c?.title ? (c.pr_status ? "line" : "no line") : "no session"; };
      return { ann: await of(w.ann), bo: await of(w.bo), cy: await of(w.cy) };
    };
    // Without a link the public answer is the reader's own access alone.
    await w.t.run((ctx) => ctx.db.patch(w.conv, { share_token: undefined }));
    for (const read of Object.values(READS)) {
      await share({ is_private: true, team_id: undefined, team_visibility: "private" });
      expect(await lines(read)).toEqual({ ann: "line", bo: "no session", cy: "no session" });
      await share({ is_private: false, team_id: w.team, team_visibility: "full" });
      expect(await lines(read)).toEqual({ ann: "line", bo: "no line", cy: "line" });
      await share({ is_private: false, team_id: w.prTeam, team_visibility: "full" });
      expect(await lines(read)).toEqual({ ann: "line", bo: "no session", cy: "line" });
    }
  });

  test("a session's added people follow the same rule, on the page and in the inbox", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (const u of [w.bo, w.cy]) await ctx.db.insert("session_owners", { conversation_id: w.conv, user_id: u, added_by: w.ann, added_at: NOW } as any);
    });
    const inbox = (u: Id<"users">) => w.t.run(async (ctx) => (await collectInboxSessionsByIds(ctx as any, u, [String(w.conv)])).sessions[0] as any);
    for (const [u, want] of [[w.ann, shown], [w.cy, shown], [w.bo, null]] as const) {
      expect(await inbox(u)).toMatchObject({ title: "Sample session", pr_status: want });
      expect((await READS.getConversationWithMeta(w, u)) as any).toMatchObject({ access_level: "owner", pr_status: want });
    }
  });

  test("the prompts page names it to the same people", async () => {
    const w = await world();
    expect((await day(w, w.cy)).pr).toBe("acme/other#7");
    const bo = await day(w, w.bo);
    expect(bo.text).toBe("p1");
    expect(bo.pr).toBeUndefined();
  });

  test("the inbox row is stamped for its viewer, asking once for each team", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const conv = (await ctx.db.get(w.conv))!;
      let asked = 0;
      const db = { query: (t: any) => { asked++; return ctx.db.query(t); } };
      const getDoc = Object.assign(async () => null, { ctx: { db } });
      for (const [u, want] of [[w.cy, shown], [w.cy, shown], [w.bo, null]] as const) {
        const row: any = { pr_status: null };
        await stampPrStatus(row, conv, u, getDoc);
        expect(row.pr_status).toEqual(want);
      }
      expect(asked).toBe(2);
      const child = {};
      await stampPrStatus(child, conv, w.cy, getDoc);
      expect(child).toEqual({});
    });
  });

  test("the sync log clears it for a reader outside that team, and nothing else", async () => {
    const w = await world();
    const conv = await w.t.run((ctx) => ctx.db.get(w.conv));
    const row = { position: 1, entity_type: "conversations", entity_id: String(w.conv), op: "upsert", access_owner: String(w.ann), access_key: `team:${w.team}`, access_grants: [`team:${w.team}`], patch: { title: "Sample session", pr_status: conv!.pr_status } };
    const read = (u: Id<"users">, ...teams: string[]) => projectAction(row, { userId: String(u), heldKeys: new Set([`user:${u}`, ...teams.map((x) => `team:${x}`)]) });
    expect(read(w.cy, w.team, w.prTeam).patch).toEqual({ title: "Sample session", pr_status: shown });
    expect(read(w.bo, w.team)).toMatchObject({ op: "upsert", patch: { title: "Sample session" }, unset: ["pr_status"] });
    expect(read(w.bo, w.team).patch).not.toHaveProperty("pr_status");
    expect(projectAction(row, undefined).patch).not.toHaveProperty("pr_status");
  });

  test("the session's own person follows the same rule once the team is known", async () => {
    const w = await world({ annIn: false });
    expect((await READS.getConversationWithMeta(w, w.ann)).pr_status).toBeNull();
  });

  test("a line without its team shows to the session's own person alone, until the backfill fills it in", async () => {
    const w = await world({ withTeam: false });
    const read = READS.getConversationWithMeta;
    expect((await read(w, w.ann)).pr_status).toEqual(shown);
    expect((await read(w, w.cy)).pr_status).toBeNull();
    const run = (args: any) => w.t.mutation((internal as any).prStatusTeamBackfill.run, args);
    expect(await run({})).toMatchObject({ dryRun: true, filled: 1, done: true });
    expect((await read(w, w.cy)).pr_status).toBeNull();
    await expect(run({ dryRun: false })).rejects.toThrow("names max");
    expect(await run({ dryRun: false, max: 1 })).toMatchObject({ filled: 1, already: 0, done: true });
    expect((await read(w, w.cy)).pr_status).toEqual(shown);
    expect((await read(w, w.bo)).pr_status).toBeNull();
    expect(await run({ dryRun: false, max: 1 })).toMatchObject({ filled: 0, already: 1 });
  });

  test("the backfill stops at the count it was given, and its undo takes back only what it filled in", async () => {
    const w = await world({ withTeam: false });
    const run = (args: any) => w.t.mutation((internal as any).prStatusTeamBackfill.run, args);
    const stored = (id: Id<"conversations">) => w.t.run(async (ctx) => (await ctx.db.get(id))!.pr_status!);
    const before = await stored(w.conv);
    const more = await w.t.run(async (ctx) => {
      const { _id, _creationTime, short_id, pr_status, ...conv } = (await ctx.db.get(w.conv))! as any;
      const { _id: _p, _creationTime: _c, ...pull } = (await ctx.db.get(w.pr))! as any;
      const ids: Id<"conversations">[] = [];
      for (const n of [8, 9]) {
        const id = await ctx.db.insert("conversations", { ...conv, session_id: `s${n}`, share_token: `link-${n}` });
        const pr = await ctx.db.insert("pull_requests", { ...pull, number: n, github_pr_id: n, linked_session_ids: [id], shepherd_conversation_id: id });
        // 8 was written before the change went live and has no team; 9 was written after it, team and all.
        await ctx.db.patch(id, { pr_status: { ...pr_status, pr_id: pr, number: n, ...(n === 9 ? { at: pr_status.at + 1_000, team_id: w.prTeam } : {}) } });
        ids.push(id);
      }
      return ids;
    });
    const live = before.at + 500;
    expect(await run({})).toMatchObject({ filled: 2, already: 1 });
    // One more than the approved count: the second stays as it was, and no page follows.
    expect(await run({ dryRun: false, auto: true, max: 1 })).toMatchObject({ filled: 1, stopped: true, done: false });
    expect(await run({ dryRun: false, max: 1 })).toMatchObject({ filled: 1, stopped: false, done: true });
    expect([await stored(w.conv), await stored(more[0]!)].map((s) => s.team_id)).toEqual([w.prTeam, w.prTeam]);
    const kept = await stored(more[1]!);

    expect(await run({ undoBefore: live })).toMatchObject({ dryRun: true, cleared: 2, already: 1 });
    expect((await stored(w.conv)).team_id).toBe(w.prTeam);
    expect(await run({ undoBefore: live, dryRun: false, max: 2 })).toMatchObject({ cleared: 2, already: 1, done: true });
    expect(await stored(w.conv)).toEqual(before);
    expect(await stored(more[0]!)).not.toHaveProperty("team_id");
    expect(await stored(more[1]!)).toEqual(kept);
  });

  test("the count holds across the pages it schedules itself", async () => {
    jest.useFakeTimers();
    try {
      const w = await world({ withTeam: false });
      await w.t.run(async (ctx) => {
        const { _id, _creationTime, short_id, pr_status, ...conv } = (await ctx.db.get(w.conv))! as any;
        const { _id: _p, _creationTime: _c, ...pull } = (await ctx.db.get(w.pr))! as any;
        for (const n of [8, 9, 10]) {
          const id = await ctx.db.insert("conversations", { ...conv, session_id: `s${n}`, share_token: `link-${n}` });
          const pr = await ctx.db.insert("pull_requests", { ...pull, number: n, github_pr_id: n, linked_session_ids: [id], shepherd_conversation_id: id });
          await ctx.db.patch(id, { pr_status: { ...pr_status, pr_id: pr, number: n } });
        }
      });
      await w.t.mutation((internal as any).prStatusTeamBackfill.run, { dryRun: false, auto: true, numItems: 1, max: 3 });
      await w.t.finishAllScheduledFunctions(() => jest.runAllTimers());
      const filled = await w.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c.pr_status?.team_id).length);
      expect(filled).toBe(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test("the stored team never rides along, and nobody signed out reads it", async () => {
    const w = await world();
    const conv = (await w.t.run((ctx) => ctx.db.get(w.conv)))!;
    expect(conv.pr_status!.team_id).toBe(w.prTeam);
    await w.t.run(async (ctx) => {
      expect(await prStatusFor(ctx, w.cy, conv)).not.toHaveProperty("team_id");
      expect(await prStatusFor(ctx, null, conv)).toBeNull();
    });
    const link = await w.t.query(api.conversations.getConversationWithMeta, { conversation_id: w.conv, share_token: "link-token" });
    expect(link).not.toHaveProperty("pr_status");
  });
});
