import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { appendSyncAction } from "./syncLog";
import { accessStampFor } from "./lib/accessKeys";
import { hideConversationForViewer } from "./inboxHides";

// Every read that carries a session's inbox row, run by each kind of reader.

const HOUR = 60 * 60_000;

async function seed() {
  const t = convexTest(schema, allModules);
  const s = await t.run(async (ctx) => {
    const now = Date.now();
    const user = (name: string) => ctx.db.insert("users", { name } as any);
    const [ada, bo, coOwner, outsider] = [await user("Ada"), await user("Bo"), await user("Co"), await user("Out")];
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" });
    const other = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "o" });
    for (const u of [ada, bo, coOwner]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now - 100 * HOUR });
    await ctx.db.insert("team_memberships", { user_id: outsider, team_id: other, role: "member", joined_at: now - 100 * HOUR });
    const session = (label: string, extra: Record<string, unknown>) => ctx.db.insert("conversations", {
      user_id: ada, team_id: team, is_private: false, agent_type: "claude_code", session_id: label, title: label,
      started_at: now - 3 * HOUR, updated_at: now - 2 * HOUR, message_count: 4, last_message_role: "assistant", status: "active",
      settle_verdict: "needs_input", settle_verdict_at: now - HOUR, settle_ask: { need: "answer", text: `words of ${label}` },
      last_comment_excerpt: `comment on ${label}`, last_message_preview: `prompt of ${label}`,
      ...extra,
    } as any);
    const summary = await session("summary", { team_visibility: "summary" });
    const summaryChild = await session("summary child", { team_visibility: "summary", parent_conversation_id: summary, is_subagent: true });
    const privateSource = await session("private source", { is_private: true, team_visibility: "private" });
    const sharedTarget = await session("shared target", { team_visibility: "summary" });
    const full = await session("full", { team_visibility: "full", handed_off_from_conversation_id: privateSource, handed_off_to_conversation_id: sharedTarget });
    const fullChild = await session("full child", { team_visibility: "full", parent_conversation_id: full, is_subagent: true });
    const mixedChild = await session("mixed child", { team_visibility: "summary", parent_conversation_id: full, is_subagent: true });
    const privateChild = await session("private child", { is_private: true, team_visibility: "private", parent_conversation_id: full, is_subagent: true });
    const sharedHandoff = await session("shared handoff", { team_visibility: "full", parent_conversation_id: full, parent_message_uuid: "plan-handoff" });
    const privateHandoff = await session("private handoff", { is_private: true, team_visibility: "private", parent_conversation_id: full, parent_message_uuid: "plan-handoff" });
    for (const [id, label] of [[privateChild, "private child"], [fullChild, "full child"]] as const) {
      await ctx.db.insert("managed_sessions", { session_id: label, conversation_id: id, user_id: ada, pid: 1, started_at: now - HOUR, last_heartbeat: now, agent_status: "working", agent_status_updated_at: now } as any);
    }
    for (const u of [ada, bo, coOwner, outsider]) await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(`tok-${u}`), name: "cli", created_at: now, last_used_at: now } as any);
    for (const id of [summary, full]) await ctx.db.insert("session_owners", { conversation_id: id, user_id: coOwner, added_by: ada, added_at: now } as any);
    const linkChild = await session("link child", { is_private: true, team_visibility: "private", share_token: "tok-link", parent_conversation_id: full, is_subagent: true });
    const expiredChild = await session("expired child", { parent_conversation_id: full, is_subagent: true, temporary_expired_at: now });
    // Sessions Co runs, one per list that holds a person's own, each linked to sessions Ada never shared.
    const own: Record<string, any> = {};
    for (const [list, extra] of Object.entries({
      favorites: { is_favorite: true }, killed: { inbox_killed_at: now }, closed: { inbox_closed_at: now, inbox_dismissed_at: now }, dismissed: { inbox_dismissed_at: now, status: "completed" },
    })) {
      own[list] = await session(`own ${list}`, { user_id: coOwner, handed_off_from_conversation_id: privateSource, ...extra });
      await session("private linked child", { is_private: true, team_visibility: "private", parent_conversation_id: own[list], is_subagent: true });
      await session("private linked handoff", { is_private: true, team_visibility: "private", parent_conversation_id: own[list], parent_message_uuid: "plan-handoff" });
    }
    await ctx.db.insert("messages", { conversation_id: full, message_uuid: "m-full", role: "assistant", content: "on it", timestamp: now } as any);
    const ids = { summary, summaryChild, full, fullChild, mixedChild, privateChild, sharedHandoff, privateHandoff, privateSource, sharedTarget, linkChild };
    // The sync log's rows as a write leaves them: the owner's scope, each owner's, and the team's for a reader who asks for it.
    for (const id of Object.values(ids)) {
      const doc = (await ctx.db.get(id))!;
      const access = await accessStampFor(ctx, "conversations", doc);
      for (const scope of [ada, ...(access?.access_grants ?? [])].map((u) => `user:${u}`).concat(`team:${team}`)) {
        await appendSyncAction(ctx.db, null, scope, "conversations", String(id), "upsert", { cargo: { patch: { settle_ask: doc.settle_ask, last_comment_excerpt: doc.last_comment_excerpt } }, access: async () => access });
      }
    }
    return { ada, bo, coOwner, outsider, team, ids, own, expiredChild };
  });
  return { t, ...s };
}

type Seeded = Awaited<ReturnType<typeof seed>>;
type Reader = { query: Seeded["t"]["query"] };

/** Every read a client or the CLI takes inbox rows from, by name. */
async function readAll(s: Seeded, reader: Reader, who?: string): Promise<Record<string, unknown>> {
  const ids = Object.values(s.ids).map(String);
  const out: Record<string, unknown> = {};
  const read = async (name: string, run: () => Promise<unknown>) => {
    try { out[name] = await run(); } catch (e) { out[name] = { refused: String(e) }; }
  };
  for (const include_liveness of [true, false]) {
    await read(`board, liveness ${include_liveness}`, () => reader.query(api.conversations.listTeamInboxSessions, { activeTeamId: s.team, show_all: true, include_liveness }));
    await read(`inbox, liveness ${include_liveness}`, () => reader.query(api.conversations.listInboxSessions, { show_all: true, include_liveness }));
  }
  await read("crawl", async () => ({ sessions: ((await reader.query(api.conversations.listInboxSessionsPaginated, { paginationOpts: { numItems: 100, cursor: null } })) as any).page }));
  const page = { paginationOpts: { numItems: 100, cursor: null } };
  await read("favorites", () => reader.query(api.conversations.listFavoriteSessions, {}));
  await read("killed", async () => ({ sessions: ((await reader.query(api.conversations.listKilledSessions, page)) as any).page }));
  await read("closed", async () => ({ sessions: ((await reader.query(api.conversations.listClosedSessions, page)) as any).page }));
  await read("dismissed", async () => ({ sessions: await reader.query(api.conversations.listDismissedSessions, {}) }));
  await read("inbox overlay", () => reader.query(api.conversations.sessionsLiveness, {}));
  await read("board overlay", () => reader.query(api.conversations.teamSessionsLiveness, { activeTeamId: s.team }));
  await read("by ids", () => reader.query(api.conversations.getInboxSessionsByIds, { ids }));
  await read("waiting", () => reader.query(api.orgWaiting.list, { team_id: s.team }));
  await read("cli list", () => reader.query(api.conversations.inboxForCLI, { api_token: `tok-${who}`, show_all: true }));
  for (const id of ids) {
    await read(`cli named ${id}`, () => reader.query(api.conversations.inboxForCLI, { api_token: `tok-${who}`, show_all: true, session_ids: [id] }));
    await read(`open ${id}`, () => reader.query(api.conversations.getConversation, { conversation_id: id as any }));
  }
  for (const scope_key of [`user:${s.ada}`, `user:${s.coOwner}`, `team:${s.team}`]) {
    await read(`log ${scope_key}`, () => reader.query(api.syncLog.getRange, { scope_key, from: 0, cargo: true }));
  }
  return out;
}

const rowOf = (res: any, id: unknown) => res?.sessions?.find((r: any) => String(r._id) === String(id));
const readsWith = (all: Record<string, unknown>, words: string) => Object.keys(all).filter((k) => JSON.stringify(all[k] ?? null).includes(words));
const as = (s: Seeded, who: Seeded["ada"]) => readAll(s, s.t.withIdentity({ subject: who }), who);

const BOARDS = ["board, liveness true", "board, liveness false"];

test("what a teammate reads", async () => {
  const s = await seed();
  const all = await as(s, s.bo);
  for (const name of BOARDS) {
    for (const id of [s.ids.summary, s.ids.summaryChild, s.ids.full, s.ids.fullChild, s.ids.mixedChild]) expect(rowOf(all[name], id)?.settle_verdict).toBe("needs_input");
    expect(rowOf(all[name], s.ids.full)).toMatchObject({ settle_ask: { need: "answer", text: "words of full" }, last_comment_excerpt: "comment on full" });
    expect(rowOf(all[name], s.ids.fullChild).settle_ask).toEqual({ need: "answer", text: "words of full child" });
    for (const id of [s.ids.summary, s.ids.summaryChild, s.ids.mixedChild]) expect(rowOf(all[name], id).settle_ask).toBeNull();
  }
  expect(rowOf(all.waiting, s.ids.summary)).toMatchObject({ settle_ask: null, last_comment_excerpt: null });
  expect(rowOf(all.waiting, s.ids.full).settle_ask.text).toBe("words of full");
  for (const label of ["summary", "mixed child", "private"]) {
    for (const kind of ["words of", "comment on", "prompt of"]) expect([kind, label, readsWith(all, `${kind} ${label}`)]).toEqual([kind, label, []]);
  }
});

test("which children a reader is shown", async () => {
  const s = await seed();
  for (const reader of [s.bo, s.coOwner]) {
    const all = await as(s, reader);
    for (const id of [s.ids.privateChild, s.ids.privateHandoff]) expect(readsWith(all, String(id)).filter((k) => !k.startsWith("log "))).toEqual([]);
    expect(readsWith(all, '"title":"private')).toEqual([]);
    // The newest handoff they may be shown, past a newer one they may not.
    for (const name of [...BOARDS, "waiting", ...(reader === s.coOwner ? ["inbox, liveness true", "inbox, liveness false", "by ids"] : [])]) {
      const row = rowOf(all[name], s.ids.full);
      expect([name, String(row.implementation_session?._id)]).toEqual([name, String(s.ids.sharedHandoff)]);
      expect([name, row.handed_off_from_details, row.handed_off_to_details?.title]).toEqual([name, null, "shared target"]);
    }
  }
  const theirs = await as(s, s.coOwner);
  for (const [list, id] of Object.entries(s.own)) expect([list, rowOf(theirs[list], id)?.title]).toEqual([list, `own ${list}`]);
  expect(rowOf(theirs.crawl, s.own.favorites).title).toBe("own favorites");
  for (const id of [s.ids.fullChild, s.ids.mixedChild]) expect(rowOf(theirs["inbox, liveness true"], id)).toBeDefined();
  const mine = await as(s, s.ada);
  for (const name of ["inbox, liveness true", "inbox, liveness false", "by ids", "crawl"]) {
    const row = rowOf(mine[name], s.ids.full);
    expect([name, String(row.implementation_session._id), row.handed_off_from_details.title]).toEqual([name, String(s.ids.privateHandoff), "private source"]);
  }
  expect(rowOf(mine.crawl, s.ids.privateChild).title).toBe("private child");
  expect(readsWith(mine, '"title":"expired')).toEqual([]);
  expect(rowOf(mine[BOARDS[0]], s.ids.privateChild).settle_ask.text).toBe("words of private child");
});

test("what readers outside the team read", async () => {
  const s = await seed();
  for (const all of [await as(s, s.outsider), await readAll(s, s.t)]) {
    for (const kind of ["words of", "comment on", "prompt of"]) expect(readsWith(all, kind)).toEqual([]);
    for (const name of [...BOARDS, "waiting", "by ids", "cli list"]) for (const id of Object.values(s.ids)) expect(rowOf(all[name], id)).toBeUndefined();
  }
});

test("what the runner and a co-owner read, through every read above", async () => {
  const s = await seed();
  const mine = await as(s, s.ada);
  expect(Object.entries(mine).filter(([k, r]) => (r as any)?.refused && k !== `log user:${s.coOwner}`)).toEqual([]);
  expect(readsWith(mine, "words of summary")).toEqual(expect.arrayContaining([
    ...BOARDS, "inbox, liveness true", "inbox, liveness false", "by ids", "waiting", "cli list", `cli named ${s.ids.summary}`, `open ${s.ids.summary}`, `log user:${s.ada}`,
  ]));
  expect(rowOf(mine["inbox, liveness true"], s.ids.summaryChild).settle_ask.text).toBe("words of summary child");
  const theirs = await as(s, s.coOwner);
  expect(readsWith(theirs, "words of summary")).toEqual(expect.arrayContaining(["by ids", "cli list", `log user:${s.coOwner}`]));
  expect(readsWith(theirs, "words of mixed child")).toEqual([]);
});

// Two rules decide what sits under a session. Its own page lists what the
// reader can open, or what has a link of its own (lib/access
// childrenForReader); the inbox lists show what they run, own or have shared
// with a team of theirs, a summary included (listingRule).
test("a session's page and the inbox lists side by side", async () => {
  const s = await seed();
  const { full, fullChild, mixedChild, sharedHandoff, privateChild, privateHandoff, linkChild } = s.ids;
  const nested = { fullChild, mixedChild, sharedHandoff, privateChild, privateHandoff, linkChild, expiredChild: s.expiredChild };
  const names = (has: (id: string) => boolean) => Object.entries(nested).filter(([, id]) => has(String(id))).map(([name]) => name).sort();
  const shown = async (who: Seeded["ada"] | null) => {
    const reader: Reader = who ? s.t.withIdentity({ subject: who }) : s.t;
    const all = await readAll(s, reader, who ?? undefined);
    const page: any = await reader.query(api.conversations.getConversationWithMeta, { conversation_id: String(full) });
    const messages: any = await reader.query(api.conversations.getConversationMessages, { conversation_id: full }).catch(() => null);
    const onPage = (r: any) => names((id) => !!r?.child_conversations?.some((c: any) => String(c._id) === id));
    const inList = (name: string) => names((id) => !!rowOf(all[name], id) || String(rowOf(all[name], full)?.implementation_session?._id) === id);
    return {
      page: onPage(page), messages: messages?.child_conversations?.length ? onPage(messages) : null,
      board: BOARDS.map(inList), inbox: ["inbox, liveness true", "inbox, liveness false"].map(inList),
    };
  };
  const twice = (list: string[]) => [list, list];
  const open = ["fullChild", "linkChild", "sharedHandoff"];
  const listed = ["fullChild", "mixedChild", "sharedHandoff"];
  expect(await shown(s.bo)).toEqual({ page: open, messages: open, board: twice(listed), inbox: twice([]) });
  expect(await shown(s.coOwner)).toEqual({ page: open, messages: open, board: twice(listed), inbox: twice(listed) });
  const every = Object.keys(nested).filter((n) => n !== "expiredChild").sort();
  expect(await shown(s.ada)).toEqual({ page: every, messages: every, board: twice(every), inbox: twice(every) });
  for (const who of [s.outsider, null]) expect(await shown(who)).toEqual({ page: [], messages: null, board: twice([]), inbox: twice([]) });
});

// A parked parent's handoff comes from the candidate pool, the dismissed list's from its own children read.
test("the handoff a parked session points to", async () => {
  const s = await seed();
  const parents = await s.t.run(async (ctx) => {
    const now = Date.now();
    const session = (title: string, minutesAgo: number, extra: Record<string, unknown>) => ctx.db.insert("conversations", {
      user_id: s.ada, team_id: s.team, is_private: true, team_visibility: "private", agent_type: "claude_code", session_id: `${title} ${Math.random()}`, title,
      started_at: now - minutesAgo * 60_000, updated_at: now - minutesAgo * 60_000, message_count: 4, last_message_role: "assistant", status: "active", ...extra,
    } as any);
    const out: Record<string, any> = {};
    for (const [name, extra] of Object.entries({ dismissed: { inbox_dismissed_at: now, status: "completed" }, stashed: { inbox_stashed_at: now } })) {
      const parent = out[name] = await session(`parked ${name}`, 90, extra);
      for (let i = 0; i < 6; i++) await session("ordinary child", 80, { parent_conversation_id: parent, is_subagent: true });
      const handoff = { parent_conversation_id: parent, parent_message_uuid: "plan-handoff" };
      await session("older handoff", 60, handoff);
      await session("newer handoff", 40, handoff);
      await session("expired handoff", 20, { ...handoff, temporary_expired_at: now });
    }
    return out;
  });
  const mine = await as(s, s.ada);
  for (const [list, name] of [["inbox, liveness true", "dismissed"], ["inbox, liveness false", "dismissed"], ["inbox, liveness true", "stashed"], ["inbox, liveness false", "stashed"], ["dismissed", "dismissed"]] as const) {
    expect([list, name, rowOf(mine[list], parents[name])?.implementation_session?.title]).toEqual([list, name, "newer handoff"]);
  }
});

// Assigning the newest handoff to a teammate takes it off the runner's inbox, not off the parent it carries on from.
test("the handoff a session points to after a teammate takes it", async () => {
  for (const ownersModel of [false, true]) {
    const s = await seed();
    const parents = await s.t.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.patch(s.team, { features: { session_owners: ownersModel } } as any);
      const session = (title: string, extra: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: s.ada, team_id: s.team, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: `${title} ${Math.random()}`, title,
        started_at: now - HOUR, updated_at: now - HOUR, message_count: 4, last_message_role: "assistant", status: "active", ...extra,
      } as any);
      const out: Record<string, any> = {};
      for (const [name, extra] of Object.entries({ open: {}, dismissed: { inbox_dismissed_at: now, status: "completed" }, stashed: { inbox_stashed_at: now } })) {
        const parent = out[name] = await session(`${name} parent`, extra);
        const handoff = { parent_conversation_id: parent, parent_message_uuid: "plan-handoff" };
        await session("kept handoff", handoff);
        const taken = await session("taken handoff", { ...handoff, owner_user_id: s.bo });
        await ctx.db.insert("session_owners", { conversation_id: taken, user_id: s.bo, added_by: s.ada, added_at: now } as any);
      }
      return out;
    });
    const mine = await as(s, s.ada);
    for (const list of ["inbox, liveness true", "inbox, liveness false"]) {
      expect(mine[list], list).toBeDefined();
      expect([ownersModel, list, (mine[list] as any).sessions.some((r: any) => r.title === "taken handoff")]).toEqual([ownersModel, list, false]);
      for (const [name, id] of Object.entries(parents)) {
        expect([ownersModel, list, name, rowOf(mine[list], id)?.implementation_session?.title]).toEqual([ownersModel, list, name, "taken handoff"]);
      }
    }
  }
});

// The team board leaves out a teammate's session its reader hid. A parked parent still points to it.
test("the handoff a parked session points to when the board leaves that handoff out", async () => {
  for (const ownersModel of [false, true]) {
    const s = await seed();
    const parents = await s.t.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.patch(s.team, { features: { session_owners: ownersModel } } as any);
      const session = (title: string, extra: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: s.ada, team_id: s.team, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: `${title} ${Math.random()}`, title,
        started_at: now - HOUR, updated_at: now - HOUR, message_count: 4, last_message_role: "assistant", status: "active", ...extra,
      } as any);
      const out: Record<string, any> = {};
      for (const [parked, extra] of Object.entries({ dismissed: { inbox_dismissed_at: now, status: "completed" }, stashed: { inbox_stashed_at: now } })) {
        const parent = out[parked] = await session(`${parked} parent`, { ...extra, owner_user_id: s.coOwner });
        await ctx.db.insert("session_owners", { conversation_id: parent, user_id: s.coOwner, added_by: s.ada, added_at: now } as any);
        const handoff = { parent_conversation_id: parent, parent_message_uuid: "plan-handoff" };
        await session("older handoff", handoff);
        const newer = await session("newer handoff", handoff);
        expect(await hideConversationForViewer(ctx, s.coOwner, await ctx.db.get(newer), "dismiss")).toBe(true);
        await session("private handoff", { ...handoff, is_private: true, team_visibility: "private" });
      }
      return out;
    });
    const theirs = await as(s, s.coOwner);
    for (const list of BOARDS) {
      expect([ownersModel, list, (theirs[list] as any).sessions.some((r: any) => r.title === "newer handoff")]).toEqual([ownersModel, list, false]);
      for (const [name, id] of Object.entries(parents)) {
        expect([ownersModel, list, name, rowOf(theirs[list], id)?.implementation_session?.title]).toEqual([ownersModel, list, name, "newer handoff"]);
      }
    }
  }
});
