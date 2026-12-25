import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import { teamLinks, type Opts } from "../scripts/team-links";
import { checkConversationAccess } from "./privacy";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function setup() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  // The runner reads full session ids out of text by their shape, which the test database's ids do not have.
  const long = new Map<string, any>(), short = new Map<string, string>();
  const s = await t.run(async (ctx: any) => {
    const [admin, member] = [await ctx.db.insert("users", { name: "Admin" }), await ctx.db.insert("users", { name: "Member" })];
    const [team, elsewhere] = [await ctx.db.insert("teams", { name: "A", created_at: now, invite_code: "a" }), await ctx.db.insert("teams", { name: "B", created_at: now, invite_code: "b" })];
    let n = 0;
    const conv = async (extra = {}) => {
      const id = await ctx.db.insert("conversations", { user_id: member, team_id: team, agent_type: "claude_code", session_id: `s${++n}`, started_at: now, updated_at: now, message_count: 1, is_private: false, team_visibility: "full", status: "active", share_token: uuid(n), ...extra });
      const name = `jx7${String(n).padStart(29, "0")}`;
      long.set(name, id), short.set(id, name);
      return name;
    };
    return { admin, member, team, members: await conv(), admins: await conv({ user_id: admin }), handed: await conv({ owner_user_id: admin }), pinned: await conv({ profile_pinned_at: now }), off: await conv({ share_token: undefined }), other: await conv({ team_id: elsewhere }) };
  });
  const row = (name: string) => t.run((ctx: any) => ctx.db.get(long.get(name)));
  const files: Record<string, any[]> = {}, said: string[] = [];
  const run = async (fn: string, args: any) => {
    const real = { ...args, ...(args.ids ? { ids: args.ids.map((i: string) => long.get(i)) } : {}), ...(args.links ? { links: args.links.map((l: any) => ({ ...l, id: long.get(l.id) })) } : {}) };
    const f = (internal.teamLinks as any)[fn.split(":")[1]!];
    const out: any = fn.endsWith("find") ? await t.query(f, real) : await t.mutation(f, real);
    const back = (r: any) => ({ ...r, id: short.get(r.id) });
    return Array.isArray(out) ? out.map(back) : { ...out, ids: out.ids.map((i: string) => short.get(i)), left_out: out.left_out.map(back) };
  };
  const go = (o: Partial<Opts>) => teamLinks({ mode: "off", team: s.team, by: s.admin, go: true, ...o }, run, (name, lines) => { (files[name] ??= []).push(...lines); }, (l) => said.push(l), 0);
  const audit = () => t.run(async (ctx: any) => ctx.db.query("authority_events").collect());
  const opens = async (name: string, token: string) => t.run(async (ctx: any) => checkConversationAccess(ctx, null, await ctx.db.get(long.get(name)), token));
  return { t, ...s, row, files, said, go, audit, opens };
}

describe("a team's session links", () => {
  test("a dry run counts and changes nothing", async () => {
    const s = await setup();
    expect(await s.go({ go: false })).toEqual({ on_public_profile: 1, would: 3 });
    expect(await s.audit()).toEqual([]);
    expect(Object.keys(s.files).sort()).toEqual(["left", "would"]);
  });

  test("turns every member's off, handed over or not, and leaves public profiles and other teams", async () => {
    const s = await setup();
    expect(await s.opens(s.members, uuid(1))).not.toBe("denied");
    expect(await s.go({})).toEqual({ on_public_profile: 1, done: 3 });
    for (const id of [s.members, s.admins, s.handed]) expect((await s.row(id)).share_token).toBeUndefined();
    for (const id of [s.pinned, s.other]) expect((await s.row(id)).share_token).toBeTruthy();
    expect(await s.opens(s.members, uuid(1))).toBe("denied");
    expect((await s.audit()).map((e: any) => [e.kind, e.actor_user_id])).toEqual(Array(3).fill(["share_link_revoked", s.admin]));
    expect(s.said.join()).not.toMatch(/0000-4000|jx7/);
    expect(await s.go({})).toEqual({ on_public_profile: 1 });
  });

  test("leaves a link turned on after the given time, and turns off one that was on before it", async () => {
    const s = await setup();
    const since = Date.now() - 1000;
    const minted = (id: any, created_at: number) => s.t.run((ctx: any) => ctx.db.insert("authority_events", { kind: "share_link_minted", actor_user_id: s.member, share_table: "conversations", conversation_id: id, created_at }));
    await minted((await s.row(s.members))._id, since + 1);
    await minted((await s.row(s.admins))._id, since - 1);
    expect(await s.go({ since, go: false })).toEqual({ on_public_profile: 1, turned_on_since: 1, would: 2 });
    expect(await s.go({ since })).toEqual({ on_public_profile: 1, turned_on_since: 1, done: 2 });
    expect((await s.row(s.members)).share_token).toBe(uuid(1));
    expect((await s.row(s.admins)).share_token).toBeUndefined();
  });

  test("with a list, touches only the sessions on it", async () => {
    const s = await setup();
    expect(await s.go({ only: `${s.members}\n${s.other}` })).toEqual({ named_without_a_link_here: 1, done: 1 });
    expect((await s.row(s.admins)).share_token).toBeTruthy();
  });

  test("turns a link on again at its old address, unless its owner made a new one", async () => {
    const s = await setup();
    await s.go({});
    const only = s.files.off!.map((l) => JSON.stringify(l)).join("\n");
    await s.t.run(async (ctx: any) => { const c = (await ctx.db.query("conversations").collect()).find((c: any) => c.user_id === s.admin); await ctx.db.patch(c._id, { share_token: uuid(99) }); });
    expect(await s.go({ mode: "on", only, go: false })).toEqual({ would: 3 });
    expect((await s.row(s.members)).share_token).toBeUndefined();
    expect(await s.go({ mode: "on", only })).toEqual({ done: 2, already_on: 1 });
    expect((await s.row(s.members)).share_token).toBe(uuid(1));
    expect((await s.row(s.admins)).share_token).toBe(uuid(99));
    expect(await s.opens(s.members, uuid(1))).not.toBe("denied");
  });
});
