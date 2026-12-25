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
    expect(await s.sweep("makePrivate", [s.mine], true)).toEqual([{ id: s.mine, result: "would", links: 0, link_on: true, running: false }]);
    await expect(s.sweep("makePrivate", [s.elsewhere, s.mine])).rejects.toThrow("own link off first");
    expect((await s.row(s.mine)).is_private).toBe(false);
    await s.sweep("turnOff", [s.mine]);
    expect(await s.sweep("makePrivate", [s.mine])).toMatchObject([{ result: "done" }]);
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
        expect(first).toMatchObject(before.team ? { result: "would", link_on: true } : { result: "already_private" });
        if (before.team) await expect(s.sweep("makePrivate", [s.mine])).rejects.toThrow("own link off first");
        else expect(await s.sweep("makePrivate", [s.mine])).toEqual([first]);
        expect([await sessionOpens(), await messageOpens(), await teamReads()]).toEqual([true, true, before.team]);

        // The session's link: only it closes.
        expect((await both("turnOff")).result).toBe("done");
        expect([await sessionOpens(), await messageOpens(), await teamReads()]).toEqual([false, true, before.team]);

        // Private: the team stops reading, and the counts say what became of the message link.
        const real = await both("makePrivate");
        expect(real).toMatchObject({ result: before.team ? "done" : "already_private", ...(before.team ? { links: before.open ? 1 : 0 } : {}) });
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
    expect(await s.sweep("makePrivate", [s.mine], true)).toMatchObject([{ result: "others_message_links" }]);
    expect(results(await s.sweep("makePrivate", [s.mine]))).toEqual(["others_message_links"]);
    expect((await s.row(s.mine)).is_private).toBe(false);
    expect(results(await s.sweep("turnOffMessages", [s.mine]))).toEqual(["already_off"]);
    expect(await s.t.query(api.messages.getSharedMessage, { share_token: token })).toBeTruthy();
  });

  describe("what is still open is told as it is, however a run goes", () => {
    type S = Awaited<ReturnType<typeof setup>>;
    type Link = { session: any; whose: "session" | "own" | "other"; token: string };
    let next = 1000;
    /** Puts links to single messages, and the session's own, on a session the other person co-owns. */
    const give = async (s: S, session: any, whose: Link["whose"][]): Promise<Link[]> => {
      const links = whose.map((w) => ({ session, whose: w, token: uuid(next++) }));
      await s.t.run(async (ctx: any) => {
        await ctx.db.insert("session_owners", { conversation_id: session, user_id: s.other, added_at: 1, added_by: s.owner } as any);
        const message_id = await ctx.db.insert("messages", { conversation_id: session, role: "user", content: "hello", timestamp: 1 });
        await ctx.db.patch(session, { share_token: links.find((l) => l.whose === "session")?.token });
        for (const l of links) if (l.whose !== "session")
          await ctx.db.insert("message_shares", { message_id, conversation_id: session, user_id: l.whose === "own" ? s.owner : s.other, share_token: l.token, created_at: Date.now() } as any);
      });
      return links;
    };
    /** The truth: every link, opened by its token. */
    const opening = async (s: S, links: Link[]) => {
      const open: Link[] = [];
      for (const l of links)
        if (l.whose === "session" ? (await checkConversationAccessIn(s.t, l.session, l.token)) === "shared" : await s.t.query(api.messages.getSharedMessage, { share_token: l.token })) open.push(l);
      return open;
    };
    /** The real runner over the real functions. Call `breakAt` fails, before it is made or (`lost`) after, when only its answer is gone. */
    const go = async (s: S, mode: "private" | "under" | "messages", really: boolean, only: any[] | undefined, breakAt = 0, lost = false) => {
      const files: Record<string, any[]> = {}, said: string[] = [], calls: string[] = [], met = new Set<string>();
      const file = (name: string, lines: any[]) => { (files[name] ??= []).push(...lines); };
      const run: Run = async (fn, args: any) => {
        const name = fn.split(":")[1], broken = calls.push(name) === breakAt;
        if (broken && !lost) throw new Error("boom");
        const f = (internal.sessionLinkSweep as any)[name];
        const answer: any = await (["look", "find", "findMessages", "under", "underOne", "stillOpen"].includes(name) ? s.t.query(f, args) : s.t.mutation(f, args));
        if (broken) throw new Error("boom");
        if (name !== "stillOpen" && name !== "under") for (const id of args.ids ?? answer.ids) met.add(id);
        return answer;
      };
      const error: string | null = await sweepLinks({ mode, user: s.owner, team: s.team, go: really, only }, run, () => {},
        (rows) => { for (const [name, lines] of Object.entries(records(mode, rows))) file(name, lines); }, (rows) => file("open", rows), (l) => said.push(l), 0).then(() => null, (e) => e.message);
      return { files, said, calls, met, error, count: JSON.parse(said.at(-1)!.replace(/^[^{]*/, "")) as Record<string, number> };
    };
    /** Screen and file say what opens now on the sessions the run met, and nothing else. */
    const agrees = async (s: S, links: Link[], ran: Awaited<ReturnType<typeof go>>) => {
      const open = await opening(s, links), listed = ran.files.open ?? [];
      const of = (id: string, whose: string) => open.filter((l) => l.session === id && l.whose === whose).length;
      for (const id of ran.met) if (open.some((l) => l.session === id)) expect(listed.map((r) => r.id)).toContain(id);
      expect(new Set(listed.map((r) => r.id)).size).toBe(listed.length);
      for (const row of listed) expect(row).toEqual({ id: row.id, link_on: of(row.id, "session") === 1, links_on: of(row.id, "own"), others_on: of(row.id, "other"), by: of(row.id, "other") ? [s.other] : [] });
      const sum = (f: (r: any) => number) => listed.reduce((n, r) => n + f(r), 0);
      expect([ran.count.own_link_still_on ?? 0, ran.count.message_links_still_on ?? 0, ran.count.other_peoples_message_links_still_on ?? 0])
        .toEqual([sum((r) => +r.link_on), sum((r) => r.links_on), sum((r) => r.others_on)]);
      return open;
    };

    test("for every visibility, every maker of a link and every holder", async () => {
      const seen = new Set<string>();
      for (const is_private of [true, false, undefined]) for (const team_visibility of [undefined, ...VISIBILITIES])
        for (const whose of [[], ["own", "own"], ["other"], ["own", "own", "other"]] as const) for (const held of ["", "role", "team"]) for (const mode of ["private", "messages"] as const) {
          const s = await setup();
          // `private` refuses a session with its own link on: that is the next test's.
          const links = await give(s, s.off, mode === "messages" ? ["session", ...whose] : [...whose]);
          await s.t.run(async (ctx: any) => {
            const org_role_id = held === "role" ? await ctx.db.insert("org_roles", ROLE(s.owner, s.team)) : undefined;
            if (held === "team") await addSessionTeamOwnerRow(ctx, s.off, s.team, s.owner);
            await ctx.db.patch(s.off, { is_private, team_visibility, org_role_id });
          });
          const dry = await go(s, mode, false, [s.off]);
          expect(await agrees(s, links, dry)).toEqual(links);
          const real = await go(s, mode, true, [s.off]);
          const open = await agrees(s, links, real);
          expect([dry.error, real.error]).toEqual([null, null]);
          // The dry run said what would close, and that is what closed. Nobody else's ever does.
          expect(links.length - open.length).toBe(dry.count.message_links ?? 0);
          expect(real.count.message_links).toBe(dry.count.message_links);
          expect(open.filter((l) => l.whose !== "own")).toEqual(links.filter((l) => l.whose !== "own"));
          if (mode === "messages") continue;
          // The team cannot read it any more, or it is listed as left as it is, with the reason.
          const left = real.files["private-left"];
          expect(isConversationTeamVisibleSync(await s.row(s.off), "full")).toBe(left.length === 1);
          expect(dry.files["private-left"]).toEqual(left);
          seen.add(left[0]?.why ?? (real.files.private.length ? "done" : "already_private"));
        }
      expect(seen).toEqual(new Set(["done", "already_private", "team_session", "held_by_role", "others_message_links"]));
    }, 40_000);

    /** One named session with two under it, each with a link of the person's own; `own` puts the sessions' own links on too, `down` makes the named one private already. */
    const tree = async (own: boolean, down: boolean) => {
      const s = await setup();
      await s.t.run(async (ctx: any) => {
        for (const id of [s.off, s.pinned]) await ctx.db.patch(id, { parent_conversation_id: s.mine });
        if (down) await ctx.db.patch(s.mine, { is_private: true, team_visibility: "private" });
      });
      const links = [...(await give(s, s.mine, own ? ["session", "own", "own"] : ["own", "own"])), ...(await give(s, s.off, own ? ["session", "own"] : ["own"])), ...(await give(s, s.pinned, ["own", "other"]))];
      return { s, links };
    };

    test("a refused run: nothing changed, and every link is told", async () => {
      const { s, links } = await tree(true, false);
      const ran = await go(s, "private", true, [s.mine]);
      expect(ran.error).toContain("nothing changed, 1 of these sessions");
      expect(ran.said.at(-1)).toStartWith("stopped, up to here");
      expect(await agrees(s, links, ran)).toEqual(links);
      expect(ran.count).toMatchObject({ own_link_still_on: 1, message_links_still_on: 2 });
    });

    test("`under` with a named session that is not private yet, dry and real", async () => {
      for (const really of [false, true]) {
        const { s, links } = await tree(false, false);
        const ran = await go(s, "under", really, [s.mine]);
        expect(ran.error).toBeNull();
        expect(await agrees(s, links, ran)).toEqual(links);
        expect(ran.files.open.map((r) => r.id)).toContain(s.mine);
        expect(ran.count.message_links_still_on).toBe(really ? 2 : 4);
      }
    });

    test("a run that breaks at any call, before the call or with only its answer lost", async () => {
      let broken = 0;
      for (const mode of ["private", "under", "messages"] as const) for (const really of [false, true]) for (const own of [false, true]) for (const lost of [false, true]) {
        for (let breakAt = 1, calls = 1; breakAt <= calls; breakAt++) {
          const { s, links } = await tree(own, mode === "under");
          const ran = await go(s, mode, really, mode === "messages" ? undefined : [s.mine, s.pinned].slice(0, mode === "under" ? 1 : 2), breakAt, lost);
          calls = ran.calls.length;
          expect(ran.error).not.toBeNull();
          expect(ran.said.at(-1)).toStartWith("stopped, up to here");
          if (ran.calls[breakAt - 1] === "stillOpen") expect(ran.said.some((l) => l.startsWith("INCOMPLETE"))).toBe(true);
          else await agrees(s, links, ran);
          broken++;
        }
      }
      expect(broken).toBeGreaterThan(60);
    }, 40_000);
  });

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
    expect(await s.sweep("makePrivate", [s.mine], true)).toMatchObject([{ result: "would", links: 1 }]);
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
