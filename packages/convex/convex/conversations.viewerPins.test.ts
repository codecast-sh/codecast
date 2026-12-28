import { describe, expect, test } from "bun:test";
import { collectInboxSessionsByIds, computeInboxSessions, computeSessionsLiveness, scanInboxConversations } from "./conversations";
import { dispatch } from "./dispatch";
import { makeFakeDb } from "./testDb";

// Pinning a teammate's session wrote inbox_pinned_at, which is its owner's: the
// patch gate dropped it without a word, so the pin lived on the one device that
// made it and the card left the inbox as soon as another was opened. A pin is
// the viewer's own (session_viewer_triage) and seats the session in their inbox.
describe("a viewer's pin of a teammate's session", () => {
  const ME = "users_me";
  const MATE = "users_mate";
  const NOW = Date.now();
  const TEAM = "teams_1";
  const CONV = "conversations_mate";
  const PIN = NOW - 1000;

  const world = (over: Record<string, any> = {}, conv: Record<string, any> = {}) => makeFakeDb({
    users: [
      { _id: ME, name: "Me", email: "me@example.com", team_id: TEAM },
      { _id: MATE, name: "Mate", email: "mate@example.com", team_id: TEAM },
    ],
    teams: [{ _id: TEAM, name: "Team" }],
    team_memberships: [
      { _id: "tm_me", team_id: TEAM, user_id: ME },
      { _id: "tm_mate", team_id: TEAM, user_id: MATE },
    ],
    conversations: [
      { _id: CONV, short_id: "convmat", user_id: MATE, status: "active", started_at: NOW, updated_at: NOW, message_count: 5, team_id: TEAM, is_private: false, title: "Mate's work", ...conv },
      { _id: "conversations_mine", user_id: ME, status: "active", started_at: NOW, updated_at: NOW, message_count: 5, team_id: TEAM, is_private: false, title: "Mine" },
    ],
    session_owners: [],
    session_viewer_triage: [],
    inbox_hides: [],
    managed_sessions: [],
    messages: [],
    ...over,
  });
  const pinned = (conv: Record<string, any> = {}, over: Record<string, any> = {}) =>
    world({ session_viewer_triage: [{ _id: "svt_1", user_id: ME, conversation_id: CONV, inbox_pinned_at: PIN, updated_at: PIN }], ...over }, conv);
  const as = (user: string, db: any) => ({ auth: { getUserIdentity: async () => ({ subject: `${user}|session` }) }, db });
  const pin = (user: string, db: any, at: number | null) =>
    (dispatch as any)._handler(as(user, db), { action: "pinSession", args: [CONV], patches: { conversations: { [CONV]: { inbox_pinned_at: at } } } });
  const mineIds = async (db: any, who = ME) =>
    (await scanInboxConversations({ db }, who as any, NOW, { includeLiveness: false })).conversations.map((c: any) => String(c._id)).sort();
  const listed = async (db: any) => (await computeInboxSessions({ db } as any, ME as any, {})).sessions.find((s: any) => String(s._id) === CONV);

  test("is saved as theirs and leaves the owner's session alone", async () => {
    const db = world();
    await pin(ME, db, PIN);
    expect(db._tables.session_viewer_triage).toHaveLength(1);
    expect(db._tables.session_viewer_triage[0]).toMatchObject({ user_id: ME, conversation_id: CONV, inbox_pinned_at: PIN });
    expect(db._tables.conversations[0].inbox_pinned_at).toBeUndefined();
    expect(await mineIds(db)).toEqual([CONV, "conversations_mine"].sort());
    await pin(ME, db, null);
    expect(await mineIds(db)).toEqual(["conversations_mine"]);
  });

  test("the owner's own pin still goes on the session", async () => {
    const db = world();
    await pin(MATE, db, PIN);
    expect(db._tables.conversations[0].inbox_pinned_at).toBe(PIN);
    expect(db._tables.session_viewer_triage).toHaveLength(0);
  });

  test("someone who cannot open the session pins nothing, and a pin stops counting when access goes", async () => {
    const db = world({}, { is_private: true });
    await pin(ME, db, PIN);
    expect(db._tables.session_viewer_triage).toHaveLength(0);
    expect(await mineIds(pinned({ is_private: true }))).toEqual(["conversations_mine"]);
    expect((await collectInboxSessionsByIds({ db: pinned({ is_private: true }) }, ME as any, [CONV])).sessions).toEqual([]);
  });

  test("the inbox lists it as pinned with its live status, and byIds sends the same row", async () => {
    const db = pinned({ thread_state: "Which one?", thread_state_status: "blocked", thread_state_at: NOW });
    const row = await listed(db);
    expect(row).toMatchObject({ is_pinned: true, inbox_pinned_at: PIN, viewer_pinned_at: PIN, thread_state_status: "blocked" });
    expect((await computeSessionsLiveness({ db }, ME as any)).liveness[CONV]).toBeDefined();
    const [byId] = (await collectInboxSessionsByIds({ db }, ME as any, [CONV])).sessions;
    expect(byId).toMatchObject({ is_pinned: true, inbox_pinned_at: PIN, viewer_pinned_at: PIN, thread_state_status: "blocked" });
  });

  test("the owner's stash, close or pin never reaches the viewer's inbox", async () => {
    expect(await listed(pinned({ inbox_stashed_at: NOW }))).toMatchObject({ is_pinned: true });
    expect(await listed(pinned({ inbox_dismissed_at: NOW }))).toMatchObject({ is_pinned: true });
    const team = await scanInboxConversations({ db: world({}, { inbox_pinned_at: NOW }) }, ME as any, NOW, { includeLiveness: false, teamScope: TEAM as any });
    expect(team.conversations.find((c: any) => c._id === CONV)?.inbox_pinned_at).toBeUndefined();
  });

  test("a hide takes it out, a restore brings the pin back, and pinning again undoes a hide", async () => {
    const db = pinned();
    await (dispatch as any)._handler(as(ME, db), { action: "stashSession", args: [CONV] });
    expect(await mineIds(db)).toEqual(["conversations_mine"]);
    expect((await collectInboxSessionsByIds({ db }, ME as any, [CONV])).sessions).toEqual([]);
    await (dispatch as any)._handler(as(ME, db), { action: "restoreSession", args: [CONV] });
    expect(await mineIds(db)).toEqual([CONV, "conversations_mine"].sort());
    await (dispatch as any)._handler(as(ME, db), { action: "stashSession", args: [CONV] });
    await pin(ME, db, NOW);
    expect(await mineIds(db)).toEqual([CONV, "conversations_mine"].sort());
  });
});
