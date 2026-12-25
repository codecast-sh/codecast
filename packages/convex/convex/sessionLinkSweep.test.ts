import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import { checkConversationAccess, isConversationTeamVisibleSync } from "./privacy";
import { records, sweepLinks, type Run } from "../scripts/session-links";
import schema from "./schema";
import { addSessionTeamOwnerRow } from "./sessionOwners";
import { allModules } from "./testModules.testkit";

/** Every value the schema lets team_visibility hold. */
const VISIBILITIES: string[] = (schema.tables.conversations.validator as any).fields.team_visibility.members.map((m: any) => m.value);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const checkConversationAccessIn = (t: any, id: any, token: string) => t.run(async (ctx: any) => checkConversationAccess(ctx, null, await ctx.db.get(id), token));

const ROLE = (user_id: any, team_id: any) => ({ handle: "lead", name: "Lead", status: "active", team_id: team_id, workspace: `team:${team_id}`, reports_to: { kind: "user", user_id: user_id }, created_at: 1, updated_at: 1 } as any);

async function setup() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const owner = await ctx.db.insert("users", { name: "Owner" });
    const other = await ctx.db.insert("users", { name: "Other" });
    const [team, team2] = [await ctx.db.insert("teams", { name: "A", created_at: now, invite_code: "a" }), await ctx.db.insert("teams", { name: "B", created_at: now, invite_code: "b" })];
    for (const u of [owner, other]) for (const x of [team, team2]) await ctx.db.insert("team_memberships", { user_id: u, team_id: x, role: "member", joined_at: now, visibility: "full" });
    let n = 0;
    const conv = (extra = {}) => ctx.db.insert("conversations", {
      user_id: owner, team_id: team, agent_type: "claude_code", session_id: `s${++n}`, started_at: now, updated_at: now, message_count: 1,
      is_private: false, team_visibility: "full", status: "active", share_token: uuid(n), ...extra,
    });
    return {
      owner, other, team, mine: await conv(), pinned: await conv({ profile_pinned_at: now }), off: await conv({ share_token: undefined }),
      hidden: await conv({ is_private: true, team_visibility: "private" }),
      theirs: await conv({ user_id: other }), elsewhere: await conv({ team_id: team2 }), handed: await conv({ owner_user_id: other }),
    };
  });
  const scope = { user_id: ids.owner, team_id: ids.team };
  const row = (id: any) => t.run((ctx: any) => ctx.db.get(id));
  const audit = (kind: string) => t.run(async (ctx: any) => (await ctx.db.query("authority_events").collect()).filter((e: any) => e.kind === kind));
  return { t, ...ids, scope, row, audit, sweep: (step: "turnOff" | "makePrivate" | "turnOffMessages", list: any[], dry = false) =>
    dry ? t.query(internal.sessionLinkSweep.look, { ...scope, step, ids: list }) : t.mutation(internal.sessionLinkSweep[step], { ...scope, ids: list }) };
}
const results = (out: { result: string }[]) => out.map((r) => r.result);

describe("the session link sweep", () => {
  test("finds every linked session of the person in the team, and says what it left out", async () => {
    const s = await setup();
    const page = await s.t.query(internal.sessionLinkSweep.find, { ...s.scope, cursor: null });
    expect(new Set(page.ids)).toEqual(new Set([s.mine, s.pinned, s.hidden]));
    expect(new Set(page.left_out.map((l: any) => `${l.id} ${l.result}`))).toEqual(new Set([`${s.elsewhere} another_team`, `${s.handed} handed_to_another_person`]));
    expect(page.cursor).toBeNull();
    expect(JSON.stringify(page)).not.toContain(uuid(1));
  });

  test("a dry run counts and changes nothing", async () => {
    const s = await setup();
    expect(results(await s.sweep("turnOff", [s.mine, s.off], true))).toEqual(["would", "already_off"]);
    expect((await s.row(s.mine)).share_token).toBe(uuid(1));
    expect(results(await s.sweep("makePrivate", [s.mine, s.hidden], true))).toEqual(["would", "already_private"]);
    expect((await s.row(s.mine)).is_private).toBe(false);
    expect(await s.t.run((ctx: any) => ctx.db.query("authority_events").collect())).toEqual([]);
  });

  test("turns links off with one audit row each, and leaves everyone else's and every other team's alone", async () => {
    const s = await setup();
    const all = [s.mine, s.pinned, s.hidden, s.off, s.theirs, s.elsewhere, s.handed, "nonsense"];
    const out = await s.sweep("turnOff", all);
    expect(results(out)).toEqual(["done", "done", "done", "already_off", "another_person", "another_team", "handed_to_another_person", "gone"]);
    for (const id of [s.mine, s.pinned, s.hidden]) expect((await s.row(id)).share_token).toBeUndefined();
    for (const id of [s.theirs, s.elsewhere, s.handed]) expect((await s.row(id)).share_token).toBeTruthy();
    expect((await s.row(s.pinned)).profile_pinned_at).toBeUndefined();
    expect((await s.row(s.mine)).is_private).toBe(false);
    expect((await s.audit("share_link_revoked")).length).toBe(3);
    expect(results(await s.sweep("turnOff", all.slice(0, 3)))).toEqual(["already_off", "already_off", "already_off"]);
    expect((await s.audit("share_link_revoked")).length).toBe(3);
  });

  test("a link to a single message stays on after the session's link is off", async () => {
    const s = await setup();
    const message_id = await s.t.run((ctx: any) => ctx.db.insert("messages", { conversation_id: s.mine, role: "user", content: "hello", timestamp: Date.now() }));
    const token = await s.t.withIdentity({ subject: `${s.owner}|session` }).mutation(api.messages.generateMessageShareLink, { message_id });
    const [one] = await s.sweep("turnOff", [s.mine]);
    expect(one).toMatchObject({ result: "done" });
    expect(await s.t.query(api.messages.getSharedMessage, { share_token: token })).toBeTruthy();
  });

  test("makes only the named sessions private, and touches no other", async () => {
    const s = await setup();
    await s.sweep("turnOff", [s.mine]);
    expect(results(await s.sweep("makePrivate", [s.mine, s.hidden, s.theirs, s.elsewhere, s.handed]))).toEqual(["done", "already_private", "another_person", "another_team", "handed_to_another_person"]);
    expect(await s.row(s.mine)).toMatchObject({ is_private: true, team_visibility: "private" });
    for (const id of [s.pinned, s.theirs, s.elsewhere, s.handed]) expect((await s.row(id)).is_private).toBe(false);
    expect((await s.audit("conversation_visibility_changed")).length).toBe(1);
  });

  test("a session is not made private while its own link is on", async () => {
    const s = await setup();
    expect(await s.sweep("makePrivate", [s.mine], true)).toEqual([{ id: s.mine, result: "would", link_on: true, links: 0, links_on: 0, others_on: 0, by: [], running: false }]);
    await expect(s.sweep("makePrivate", [s.elsewhere, s.mine])).rejects.toThrow("own link off first");
    expect((await s.row(s.mine)).is_private).toBe(false);
    await s.sweep("turnOff", [s.mine]);
    expect(await s.sweep("makePrivate", [s.mine])).toMatchObject([{ result: "done", link_on: false }]);
  });

  test("lists the sessions directly under one, and leaves them as they are when it goes private", async () => {
    const s = await setup();
    await s.t.run(async (ctx: any) => {
      for (const id of [s.off, s.theirs]) await ctx.db.patch(id, { parent_conversation_id: s.mine });
      await ctx.db.patch(s.pinned, { parent_conversation_id: s.off });
    });
    expect(await s.t.query(internal.sessionLinkSweep.under, { ids: [s.mine, s.off] })).toEqual({ ids: [s.off, s.theirs, s.pinned], more: [] });
    await s.sweep("turnOff", [s.mine]);
    await s.sweep("makePrivate", [s.mine]);
    for (const id of [s.off, s.theirs, s.pinned]) expect((await s.row(id)).is_private).toBe(false);
  });

  test("a session with many under it is left to be read a page at a time", async () => {
    const s = await setup();
    await s.t.run(async (ctx: any) => {
      const { _id, _creationTime, share_token, ...row } = await ctx.db.get(s.off);
      for (let i = 0; i < 130; i++) await ctx.db.insert("conversations", { ...row, session_id: `child${i}`, parent_conversation_id: s.mine });
    });
    expect(await s.t.query(internal.sessionLinkSweep.under, { ids: [s.mine] })).toEqual({ ids: [], more: [s.mine] });
    const one = await s.t.query(internal.sessionLinkSweep.underOne, { id: s.mine, cursor: null });
    const two = await s.t.query(internal.sessionLinkSweep.underOne, { id: s.mine, cursor: one.cursor });
    expect([one.ids.length, two.ids.length, two.cursor]).toEqual([100, 30, null]);
  });

  test("says which sessions have an agent at work", async () => {
    const s = await setup();
    const row = (conversation_id: any, agent_status: string, last_heartbeat: number) => ({ conversation_id, agent_status, last_heartbeat, user_id: s.owner, session_id: String(conversation_id), pid: 1, started_at: 1 } as any);
    await s.t.run(async (ctx: any) => {
      await ctx.db.insert("managed_sessions", row(s.mine, "working", Date.now()));
      await ctx.db.insert("managed_sessions", row(s.pinned, "working", 1));
      await ctx.db.insert("managed_sessions", row(s.off, "idle", Date.now()));
    });
    expect((await s.sweep("makePrivate", [s.mine, s.pinned, s.off], true)).map((r: any) => r.running)).toEqual([true, false, false]);
  });

  describe("every way a session's visibility can be stored", () => {
    for (const is_private of [true, false, undefined]) for (const team_visibility of [undefined, ...VISIBILITIES]) {
      test(`is_private ${is_private}, team_visibility ${team_visibility}: the dry run, the real run and what opens agree`, async () => {
        const s = await setup();
        const message = await s.t.withIdentity({ subject: `${s.owner}|session` }).mutation(api.messages.generateMessageShareLink, {
          message_id: await s.t.run((ctx: any) => ctx.db.insert("messages", { conversation_id: s.mine, role: "user", content: "hello", timestamp: Date.now() })),
        });
        await s.t.run((ctx: any) => ctx.db.patch(s.mine, { is_private, team_visibility }));
        const messageOpens = async () => !!(await s.t.query(api.messages.getSharedMessage, { share_token: message }));
        const sessionOpens = async () => (await checkConversationAccessIn(s.t, s.mine, uuid(1))) === "shared";
        const teamReads = async () => isConversationTeamVisibleSync(await s.row(s.mine), "full");
        const both = async (step: "turnOff" | "makePrivate" | "turnOffMessages") => {
          const [dry] = await s.sweep(step, [s.mine], true);
          const [real] = await s.sweep(step, [s.mine]);
          const { at, ...told } = real;
          expect(told).toEqual(dry.result === "would" ? { ...dry, result: "done" } : dry);
          return real;
        };
        const before = { open: is_private === false, team: await teamReads() };
        expect([await sessionOpens(), await messageOpens()]).toEqual([true, true]);

        // With its own link on, nothing is written, whatever the visibility.
        const [first] = await s.sweep("makePrivate", [s.mine], true);
        expect(first).toMatchObject({ result: before.team ? "would" : "already_private", link_on: true });
        if (before.team) await expect(s.sweep("makePrivate", [s.mine])).rejects.toThrow("own link off first");
        else expect(await s.sweep("makePrivate", [s.mine])).toEqual([first]);
        expect([await sessionOpens(), await messageOpens(), await teamReads()]).toEqual([true, true, before.team]);

        // The session's link: only it closes.
        expect((await both("turnOff")).result).toBe("done");
        expect([await sessionOpens(), await messageOpens(), await teamReads()]).toEqual([false, true, before.team]);

        // Private: the team stops reading, and the counts say what became of the message link.
        const real = await both("makePrivate");
        expect(real).toMatchObject({ result: before.team ? "done" : "already_private", link_on: false, links: before.open ? 1 : 0, links_on: before.open ? 0 : 1 });
        expect([await teamReads(), await messageOpens()]).toEqual([false, !before.open]);

        // The messages step closes whatever is left.
        expect((await both("turnOffMessages")).result).toBe(before.open ? "already_off" : "done");
        expect(await messageOpens()).toBe(false);
      });
    }
  });

  test("a session a role holds is not made private", async () => {
    const s = await setup();
    await s.t.run(async (ctx: any) => {
      const role = await ctx.db.insert("org_roles", ROLE(s.owner, s.team));
      await ctx.db.patch(s.mine, { org_role_id: role });
    });
    expect(results(await s.sweep("makePrivate", [s.mine]))).toEqual(["held_by_role"]);
    expect((await s.row(s.mine)).is_private).toBe(false);
  });

  test("a session where someone else made a message link is not made private, and their link outlives the messages step", async () => {
    const s = await setup();
    const token = uuid(900);
    await s.t.run(async (ctx: any) => {
      await ctx.db.insert("session_owners", { conversation_id: s.mine, user_id: s.other, added_at: 1, added_by: s.owner } as any);
      const message_id = await ctx.db.insert("messages", { conversation_id: s.mine, role: "user", content: "hello", timestamp: 1 });
      await ctx.db.insert("message_shares", { message_id, user_id: s.other, share_token: token, created_at: Date.now() } as any);
    });
    expect(await s.sweep("makePrivate", [s.mine], true)).toMatchObject([{ result: "others_message_links", by: [s.other] }]);
    expect(results(await s.sweep("makePrivate", [s.mine]))).toEqual(["others_message_links"]);
    expect((await s.row(s.mine)).is_private).toBe(false);
    expect(results(await s.sweep("turnOffMessages", [s.mine]))).toEqual(["already_off"]);
    expect(await s.t.query(api.messages.getSharedMessage, { share_token: token })).toBeTruthy();
  });

  test("whatever the answer: each link that still opens is in it, counted on screen and in the file with its session", async () => {
    const seen = new Set<string>();
    for (const is_private of [true, false, undefined]) for (const team_visibility of [undefined, ...VISIBILITIES])
      for (const makers of [[], ["own", "own"], ["other"], ["own", "own", "other"]]) for (const held of ["", "role", "team"]) {
        const s = await setup();
        // Three links at most: whose each is, and the token it opens by.
        const links = makers.map((whose, i) => ({ whose, token: uuid(910 + i) }));
        await s.t.run(async (ctx: any) => {
          await ctx.db.insert("session_owners", { conversation_id: s.off, user_id: s.other, added_at: 1, added_by: s.owner } as any);
          const message_id = await ctx.db.insert("messages", { conversation_id: s.off, role: "user", content: "hello", timestamp: 1 });
          for (const l of links) await ctx.db.insert("message_shares", { message_id, conversation_id: s.off, user_id: l.whose === "own" ? s.owner : s.other, share_token: l.token, created_at: Date.now() } as any);
          const org_role_id = held === "role" ? await ctx.db.insert("org_roles", ROLE(s.owner, s.team)) : undefined;
          if (held === "team") await addSessionTeamOwnerRow(ctx, s.off, s.team, s.owner);
          await ctx.db.patch(s.off, { is_private, team_visibility, org_role_id });
        });
        // The real runner over the real functions: what it prints, and what it writes to its files.
        const run: Run = (fn, args: any) => {
          const f = (internal.sessionLinkSweep as any)[fn.split(":")[1]];
          return /:(look|find\w*)$/.test(fn) ? s.t.query(f, args) : s.t.mutation(f, args);
        };
        const go = async (really: boolean, mode: "private" | "messages" = "private") => {
          const files: Record<string, any[]> = {}, said: string[] = [];
          const count: Record<string, number> = await sweepLinks({ mode, user: s.owner, team: s.team, go: really, only: [s.off] }, run, () => {},
            (rows) => { for (const [name, lines] of Object.entries(records(mode, rows))) (files[name] ??= []).push(...lines); }, (l) => said.push(l), 0);
          expect(said.at(-1)).toContain(JSON.stringify(count));
          return { files, count };
        };
        const dry = await go(false), real = await go(true);
        // The truth, from the links themselves.
        const open: string[] = [];
        for (const l of links) if (await s.t.query(api.messages.getSharedMessage, { share_token: l.token })) open.push(l.whose);
        const own = open.filter((w) => w === "own").length, others = open.length - own;
        for (const { files, count } of [dry, real]) {
          expect([count.message_links_still_on ?? 0, count.other_peoples_message_links_still_on ?? 0, count.message_links ?? 0]).toEqual([own, others, makers.length - open.length]);
          const [listed, ...more] = files["private-open"];
          expect(more).toEqual([]);
          if (open.length) expect(listed).toMatchObject({ id: s.off, links_on: own, others_on: others, by: others ? [s.other] : [] });
          else expect(listed).toBeUndefined();
        }
        // Nobody else's link is ever closed by this step.
        expect(others).toBe(makers.filter((w) => w === "other").length);
        // The team cannot read it any more, or it is listed as left as it is, with the reason.
        const left = real.files["private-left"];
        expect(isConversationTeamVisibleSync(await s.row(s.off), "full")).toBe(left.length === 1);
        expect(dry.files["private-left"]).toEqual(left);

        // The messages step after it, with the session's own link on: it closes the person's, and says what stays.
        await s.t.run((ctx: any) => ctx.db.patch(s.off, { share_token: uuid(930) }));
        for (const really of [false, true]) {
          const { files, count } = await go(really, "messages");
          expect([count.message_links ?? 0, count.other_peoples_message_links_still_on ?? 0, count.own_link_still_on ?? 0]).toEqual([own, others, 1]);
          expect(files["messages-open"]).toEqual([{ id: s.off, result: own ? (really ? "done" : "would") : "already_off", link_on: true, links_on: undefined, others_on: others, by: others ? [s.other] : [] }]);
        }
        expect(await checkConversationAccessIn(s.t, s.off, uuid(930))).toBe("shared");
        for (const l of links) expect(!!(await s.t.query(api.messages.getSharedMessage, { share_token: l.token }))).toBe(l.whose === "other");
        seen.add(left[0]?.why ?? (real.files.private.length ? "done" : "already_private"));
      }
    expect(seen).toEqual(new Set(["done", "already_private", "team_session", "held_by_role", "others_message_links"]));
  }, 20_000);

  test("a session outside the person and team gets its reason and nothing about its links", async () => {
    const s = await setup();
    for (const step of ["turnOff", "turnOffMessages", "makePrivate"] as const)
      expect(await s.sweep(step, [s.theirs, s.elsewhere, s.handed], true)).toEqual([
        { id: s.theirs, result: "another_person" }, { id: s.elsewhere, result: "another_team" }, { id: s.handed, result: "handed_to_another_person" },
      ]);
  });

  test("someone else's message link holds a session back only where going private would close it", async () => {
    for (const [is_private, result] of [[false, "others_message_links"], [true, "done"]] as const) {
      const s = await setup();
      const token = uuid(902);
      await s.t.run(async (ctx: any) => {
        await ctx.db.patch(s.off, { is_private, team_visibility: "full" });
        await ctx.db.insert("session_owners", { conversation_id: s.off, user_id: s.other, added_at: 1, added_by: s.owner } as any);
        const message_id = await ctx.db.insert("messages", { conversation_id: s.off, role: "user", content: "hello", timestamp: 1 });
        await ctx.db.insert("message_shares", { message_id, conversation_id: s.off, user_id: s.other, share_token: token, created_at: Date.now() } as any);
      });
      expect(results(await s.sweep("makePrivate", [s.off]))).toEqual([result]);
      expect(await s.t.query(api.messages.getSharedMessage, { share_token: token })).toBeTruthy();
    }
  });

  test("a message link that opens nothing, by someone who does not own the session, does not hold it back", async () => {
    const s = await setup();
    await s.t.run(async (ctx: any) => {
      await ctx.db.patch(s.mine, { share_token: undefined });
      const message_id = await ctx.db.insert("messages", { conversation_id: s.mine, role: "user", content: "hello", timestamp: 1 });
      await ctx.db.insert("message_shares", { message_id, conversation_id: s.mine, user_id: s.other, share_token: uuid(901), created_at: Date.now() } as any);
    });
    expect(results(await s.sweep("makePrivate", [s.mine]))).toEqual(["done"]);
  });

  test("turns single message links off as a step of its own, in this team only", async () => {
    const s = await setup();
    const as = s.t.withIdentity({ subject: `${s.owner}|session` });
    const link = async (conversation_id: any) => as.mutation(api.messages.generateMessageShareLink, {
      message_id: await s.t.run((ctx: any) => ctx.db.insert("messages", { conversation_id, role: "user", content: "hello", timestamp: Date.now() })),
    });
    const [here, there] = [await link(s.mine), await link(s.elsewhere)];
    // One made before links named their session.
    await s.t.run(async (ctx: any) => { for (const m of await ctx.db.query("message_shares").collect()) await ctx.db.patch(m._id, { conversation_id: undefined }); });
    expect(await s.t.query(internal.sessionLinkSweep.findMessages, { ...s.scope, cursor: null })).toEqual({ ids: [s.mine], left_out: [{ id: s.elsewhere, result: "another_team" }], cursor: null });
    expect(await s.sweep("turnOffMessages", [s.mine, s.elsewhere], true)).toMatchObject([{ result: "would", links: 1 }, { result: "another_team" }]);
    expect(await s.sweep("makePrivate", [s.mine], true)).toMatchObject([{ result: "would", links: 1, links_on: 0 }]);
    const opens = async (share_token: string) => !!(await s.t.query(api.messages.getSharedMessage, { share_token }));
    expect(await opens(here)).toBe(true);
    expect(await s.sweep("turnOffMessages", [s.mine, s.elsewhere])).toMatchObject([{ result: "done", links: 1 }, { result: "another_team" }]);
    expect([await opens(here), await opens(there)]).toEqual([false, true]);
    expect((await s.row(s.mine)).share_token).toBe(uuid(1));
    expect(results(await s.sweep("turnOffMessages", [s.mine]))).toEqual(["already_off"]);
  });

  test("refuses a batch over the limit before it writes", async () => {
    const s = await setup();
    await expect(s.sweep("turnOff", Array(26).fill(s.mine))).rejects.toThrow("At most 25");
    expect((await s.row(s.mine)).share_token).toBe(uuid(1));
  });
});
