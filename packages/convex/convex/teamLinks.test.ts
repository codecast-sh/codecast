import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import { teamLinks, type Opts } from "../scripts/team-links";
import { writeShareLink } from "./conversations";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { checkConversationAccess, PRIVATE_LOCK } from "./privacy";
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
  const calls: { fn: string; args: any }[] = [];
  let lose = "", first: [string, () => Promise<unknown>] | null = null;
  const run = async (fn: string, args: any) => {
    calls.push({ fn, args });
    if (first?.[0] === fn) { const act = first[1]; first = null; await act(); }
    const real = { ...args, ...(args.ids ? { ids: args.ids.map((i: string) => long.get(i)) } : {}), ...(args.links ? { links: args.links.map((l: any) => ({ ...l, id: long.get(l.id) })) } : {}) };
    const f = (internal.teamLinks as any)[fn.split(":")[1]!];
    const out: any = /find|look/.test(fn) ? await t.query(f, real) : await t.mutation(f, real);
    if (fn === lose) throw new Error("timeout");
    const back = (r: any) => ({ ...r, id: short.get(r.id) });
    return Array.isArray(out) ? out.map(back) : { ...out, ids: out.ids.map((i: string) => short.get(i)) };
  };
  const go = (o: Partial<Opts>) => teamLinks({ mode: "off", team: s.team, by: s.admin, go: true, ...o }, run, (name, lines) => { (files[name] ??= []).push(...lines); }, (l) => said.push(l), 0);
  const audit = () => t.run(async (ctx: any) => ctx.db.query("authority_events").collect());
  const opens = async (name: string, token: string) => t.run(async (ctx: any) => checkConversationAccess(ctx, null, await ctx.db.get(long.get(name)), token));
  const list = () => files.list!.map((l) => JSON.stringify(l)).join("\n");
  const id = (name: string) => long.get(name);
  return { t, ...s, row, files, said, go, audit, opens, calls, list, id, loseAnswerOf: (fn: string) => { lose = fn; }, before: (fn: string, act: () => Promise<unknown>) => { first = [fn, act]; } };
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

  test("leaves the sessions it is told to leave", async () => {
    const s = await setup();
    expect(await s.go({ except: s.members })).toEqual({ named_to_stay: 1, on_public_profile: 1, done: 2 });
    expect((await s.row(s.members)).share_token).toBe(uuid(1));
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
    expect(await s.go({ only: `${s.members}\n${s.other}` })).toEqual({ done: 1 });
    expect((await s.row(s.admins)).share_token).toBeTruthy();
  });

  test("an address is on the list even when the answer to its batch is lost, and goes on again from there", async () => {
    const s = await setup();
    s.loseAnswerOf("teamLinks:turnOff");
    await expect(s.go({})).rejects.toThrow("timeout");
    s.loseAnswerOf("");
    expect((await s.row(s.members)).share_token).toBeUndefined();
    expect(s.files.off).toBeUndefined();
    expect(await s.go({ mode: "on", only: s.list() })).toEqual({ done: 3 });
    expect((await s.row(s.members)).share_token).toBe(uuid(1));
  });

  test("a link its owner replaced between the look and the write stays as it is", async () => {
    const s = await setup();
    const out = await s.t.mutation(internal.teamLinks.turnOff, { team_id: s.team, by: s.admin, ids: [s.id(s.members)], hashes: ["another"] });
    expect(out.map((r) => r.result)).toEqual(["changed_since"]);
    expect((await s.row(s.members)).share_token).toBe(uuid(1));
  });

  test("turns a link on again at its old address, and a dry run counts the same", async () => {
    const s = await setup();
    await s.go({});
    expect(await s.go({ mode: "on", only: s.list(), go: false })).toEqual({ would: 3 });
    expect((await s.row(s.members)).share_token).toBeUndefined();
    expect(await s.go({ mode: "on", only: s.list() })).toEqual({ done: 3 });
    expect((await s.row(s.members)).share_token).toBe(uuid(1));
    expect(await s.opens(s.members, uuid(1))).not.toBe("denied");
    expect(await s.go({ mode: "on", only: s.list() })).toEqual({ already_on: 3 });
  });

  test("what the owner decided since stands, and an address in use elsewhere holds back only its own session", async () => {
    const s = await setup();
    await s.go({});
    await s.t.run((ctx: any) => writeShareLink(ctx, s.member, s.id(s.members), uuid(99)));
    await s.t.run((ctx: any) => writeShareLink(ctx, s.member, s.id(s.members), null));
    await s.t.run(async (ctx: any) => patchConversationVisibility(ctx, await ctx.db.get(s.id(s.admins)), PRIVATE_LOCK, s.admin));
    const expected = { changed_since: 2 };
    expect(await s.go({ mode: "on", only: s.list(), go: false })).toEqual({ ...expected, would: 1 });
    await s.t.run((ctx: any) => ctx.db.patch(s.id(s.off), { share_token: uuid(3) }));
    expect(await s.go({ mode: "on", only: s.list(), go: false })).toEqual({ ...expected, address_in_use: 1, would: 0 });
    await s.t.run((ctx: any) => ctx.db.patch(s.id(s.off), { share_token: undefined }));
    expect(await s.go({ mode: "on", only: s.list() })).toEqual({ ...expected, done: 1 });
    expect(await s.opens(s.members, uuid(1))).toBe("denied");
    expect(await s.opens(s.admins, uuid(2))).toBe("denied");
  });

  test("a link its owner turned off stays off, after a restore or in the middle of a run, even when the owner is who decided", async () => {
    const s = await setup();
    await s.go({});
    await s.go({ mode: "on", only: s.list() });
    await s.t.run((ctx: any) => writeShareLink(ctx, s.member, s.id(s.members), null));
    await s.t.run((ctx: any) => writeShareLink(ctx, s.admin, s.id(s.admins), null));
    const expected = { already_on: 1, changed_since: 2 };
    expect(await s.go({ mode: "on", only: s.list(), go: false })).toEqual({ ...expected, would: 0 });
    expect(await s.go({ mode: "on", only: s.list() })).toEqual(expected);
    expect(await s.opens(s.members, uuid(1))).toBe("denied");

    const m = await setup();
    m.before("teamLinks:turnOff", () => m.t.run((ctx: any) => writeShareLink(ctx, m.member, m.id(m.members), null)));
    expect(await m.go({})).toEqual({ on_public_profile: 1, already_off: 1, done: 2 });
    expect(await m.go({ mode: "on", only: m.list() })).toEqual({ changed_since: 1, done: 2 });
    expect(await m.opens(m.members, uuid(1))).toBe("denied");
  });

  test("while the team bars public links none goes on, and the dry run says so", async () => {
    const s = await setup();
    await s.go({});
    await s.t.run((ctx: any) => ctx.db.patch(s.team, { policy: { public_sharing_disabled: true } }));
    expect(await s.go({ mode: "on", only: s.list(), go: false })).toEqual({ team_bars_public_links: 3, would: 0 });
    expect(await s.go({ mode: "on", only: s.list() })).toEqual({ team_bars_public_links: 3 });
    expect((await s.row(s.members)).share_token).toBeUndefined();
  });

  test("the access log names the sessions and never an address", async () => {
    const s = await setup();
    await s.t.run((ctx: any) => ctx.db.patch(s.team, { policy: { regulated_data: true } }));
    await s.go({});
    await s.go({ mode: "on", only: s.list() });
    for (const { fn, args } of s.calls) {
      const real = { ...args, ...(args.ids ? { ids: args.ids.map(s.id) } : {}), ...(args.links ? { links: args.links.map((l: any) => ({ ...l, id: s.id(l.id) })) } : {}) };
      await s.t.mutation(internal.accessLog.recordStaffRun, { actor: "staff", fn, args_json: JSON.stringify(real) });
    }
    const log = JSON.stringify(await s.t.run((ctx: any) => ctx.db.query("access_log").collect()));
    expect(log).toContain("teamLinks:turnBackOn");
    expect(log).toContain(s.id(s.members));
    expect(log).not.toContain("0000-4000");
  });
});
