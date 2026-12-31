import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createOptionsFromStub, useInboxStore } from "../inboxStore";
import { isTemporaryStub, markWhenCreated, setTemporaryMarkFailureReporter, startedTemporary } from "../temporarySlice";
import { settledDeleteNow } from "../temporaryDelete";
import { makeAppDispatch } from "../../lib/hostedKick";
import { declareViewNav } from "../viewNav";
import type { TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

/** The dispatch the app runs: the server binding inside every wrapper it puts around it (lib/hostedKick), so what these prove is what the app sends through. */
const appDispatch = (call: Parameters<typeof makeAppDispatch>[0], state?: Parameters<typeof makeAppDispatch>[2]) => makeAppDispatch(call, async () => {}, state);

// The controls of a temporary session in the store: each paints the draft in the same tick and rides dispatch to the side effect
// of the same name (convex/dispatchSettings.ts); a refusal rolls the draft back; a new-session stub with its Temporary switch on is
// marked once its create has a real id.
const ID = "k17temporaryconversationid000000";
const row = (over: Partial<TemporaryRow> = {}): TemporaryRow => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, ...over });
const st = () => useInboxStore.getState();
const tick = () => new Promise((r) => setTimeout(r, 0));
const intent = () => ({ stampPostCreateTemporary: () => {}, clearPostCreateTemporary: () => {}, hasPostCreateTemporary: () => true });
const later = async () => { for (let i = 0; i < 12; i++) await tick(); };
const open = (id: string | null) => { declareViewNav("gesture"); useInboxStore.setState({ currentSessionId: id } as any); };

describe("temporary sessions in the store", () => {
  const owner = {};
  let calls: Array<{ action: string; args: any[] }>;
  let answer: (action: string) => unknown;

  beforeEach(() => {
    calls = [];
    answer = () => null;
    useInboxStore.setState({
      temporarySessions: {}, temporarySettings: null, pending: {},
      sessions: { [ID]: { _id: ID, title: "One-off question" } }, conversations: { [ID]: { _id: ID } },
    } as any);
    // The real binding: a Delete now answer is settled where the dispatch succeeds (settleDeleteNowAnswer).
    st()._setDispatch(appDispatch(async ({ action, args }) => {
      calls.push({ action, args });
      return answer(action);
    }), { owner });
  });
  afterEach(() => st()._clearDispatch(owner));

  it("markTemporary shows the session as temporary at once and dispatches by name", async () => {
    const write = st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", conversation_id: ID });
    await write;
    expect(calls).toEqual([{ action: "markTemporary", args: [ID] }]);
  });

  it("a refused mark rolls the row back and rejects with the server's words", async () => {
    answer = () => { throw new Error("[CONVEX M(dispatch:dispatch)] Uncaught Error: Only a private session can be temporary"); };
    const write = st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toBeDefined();
    await expect(write).rejects.toThrow(/Only a private session/);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  it("Keep drops the row and un-hides an expired session on the lists' rows", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "expired", expired_at: 5, delete_at: 99 }) }, sessions: { [ID]: { _id: ID, temporary_expired_at: 5 } }, conversations: { [ID]: { _id: ID, temporary_expired_at: 5 } } } as any);
    const write = st().keepTemporary(ID);
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect((st().sessions[ID] as any).temporary_expired_at).toBeNull();
    expect((st().conversations[ID] as any).temporary_expired_at).toBeNull();
    await write;
    expect(calls).toEqual([{ action: "keepTemporary", args: [ID] }]);
  });

  it("Delete now hides the session for a day at once, and a refusal (its agent runs) puts it back", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    const write = st().deleteTemporaryNow(ID);
    const after = st().temporarySessions[ID];
    expect(after.phase).toBe("expired");
    expect(after.delete_at! - after.expired_at!).toBe(24 * 60 * 60_000);
    expect((st().sessions[ID] as any).temporary_expired_at).toBe(after.expired_at);
    await write;
    expect(calls).toEqual([{ action: "deleteTemporaryNow", args: [ID] }]);
  });

  it("a refused Delete now restores the row and the lists", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    answer = () => { throw new Error("Uncaught Error: This session's agent is still running"); };
    await expect(st().deleteTemporaryNow(ID)).rejects.toThrow(/still running/);
    expect(st().temporarySessions[ID].phase).toBe("active");
    expect((st().sessions[ID] as any).temporary_expired_at).toBeUndefined();
  });

  it("Delete now answered busy (not thrown) puts the session back on its clock and says why", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    answer = () => ({ status: "busy" });
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow(/still running/);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", created_at: 1000 });
    expect(st().temporarySessions[ID].delete_at).toBeUndefined();
    expect((st().sessions[ID] as any).temporary_expired_at).toBeNull();
    expect((st().conversations[ID] as any).temporary_expired_at).toBeNull();
  });

  it("Delete now answered permanent shows the notice of what kept it, not a countdown, and lifts the hiding", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    answer = () => ({ status: "permanent", reason: "plan" });
    await settledDeleteNow(st(), ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    expect(st().temporarySessions[ID].delete_at).toBeUndefined();
    expect((st().sessions[ID] as any).temporary_expired_at).toBeNull();
  });

  it("Delete now answered expired leaves the paint as it is", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    answer = () => ({ status: "expired", delete_at: 99 });
    await settledDeleteNow(st(), ID);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect((st().sessions[ID] as any).temporary_expired_at).toBeGreaterThan(0);
  });

  it("dismissing the notice drops the row", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "permanent", permanent_reason: "task" }) } } as any);
    const write = st().dismissTemporaryNotice(ID);
    expect(st().temporarySessions[ID]).toBeUndefined();
    await write;
    expect(calls).toEqual([{ action: "dismissTemporaryNotice", args: [ID] }]);
  });

  it("the idle limit paints at once over the default and survives a push computed before it landed", async () => {
    useInboxStore.setState({ temporarySettings: { idle_ms: 3_600_000, default_idle_ms: 3_600_000 } } as any);
    const write = st().setTemporaryIdle(4 * 3_600_000);
    expect(st().temporarySettings).toMatchObject({ idle_ms: 4 * 3_600_000, default_idle_ms: 3_600_000 });
    st().syncTable("temporarySettings", { idle_ms: 3_600_000, default_idle_ms: 3_600_000 } as any);
    expect(st().temporarySettings!.idle_ms).toBe(4 * 3_600_000);
    await write;
    expect(calls).toEqual([{ action: "setTemporaryIdle", args: [4 * 3_600_000] }]);
  });

  it("the feed is the whole set: a session that left it (kept elsewhere) leaves the store", () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    st().syncTable("temporarySessions", [] as any);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  it("a stub with its Temporary switch on is marked once its create lands, and one without is left alone", async () => {
    const marked: string[] = [];
    const store = { ...intent(), markTemporary: async (id: string) => { marked.push(id); } };
    expect(await startedTemporary(store, { _temporary: true }, ID, Promise.resolve(ID))).toBe(ID);
    await tick();
    expect(marked).toEqual([ID]);
    await startedTemporary(store, {}, "stub1", Promise.resolve("k17other"));
    await startedTemporary(store, undefined, "stub2", Promise.resolve("k17other"));
    await tick();
    expect(marked).toEqual([ID]);
  });

  it("a create that fails marks nothing, and the stub switch is local to a stub", async () => {
    const marked: string[] = [];
    const store = { ...intent(), markTemporary: async (id: string) => { marked.push(id); } };
    await expect(startedTemporary(store, { _temporary: true }, "stub3", Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(marked).toEqual([]);
    useInboxStore.setState({ sessions: { stubabc: { _id: "stubabc" } } } as any);
    st().setStubTemporary("stubabc", true);
    expect((st().sessions.stubabc as any)._temporary).toBe(true);
    st().setStubTemporary("stubabc", false);
    // Written false, not deleted: the sync host keeps a field a row it receives lacks, so only a written false turns its copy off.
    expect((st().sessions.stubabc as any)._temporary).toBe(false);
    useInboxStore.setState({ sessions: { [ID]: { _id: ID } } } as any);
    st().setStubTemporary(ID, true);
    expect((st().sessions[ID] as any)._temporary).toBeUndefined();
  });
});

describe("the Temporary choice of a create that is parked", () => {
  const STUB = "parkedstub1";
  const owner = {};
  let calls: Array<{ action: string; args: any[] }>;
  beforeEach(() => {
    calls = [];
    useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [STUB]: { _id: STUB, session_id: STUB, agent_type: "claude_code" } }, conversations: {} } as any);
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return null; }, { owner });
  });
  afterEach(() => { st()._clearDispatch(owner); setTemporaryMarkFailureReporter(() => {}); });

  it("is kept on the row when the create does not answer, and marks the session once the real id arrives", async () => {
    const parked = markWhenCreated(st(), STUB, Promise.reject(new Error("parked")));
    await expect(parked).rejects.toThrow("parked");
    await later();
    expect((st().sessions[STUB] as any)._postCreateTemporary).toBe(true);
    expect(calls.filter((c) => c.action === "markTemporary")).toEqual([]);
    st().resolveSessionId(STUB, ID);
    await later();
    expect(calls.filter((c) => c.action === "markTemporary")).toEqual([{ action: "markTemporary", args: [ID] }]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect((st().sessions[ID] as any)._postCreateTemporary).toBeFalsy();
  });

  it("marks once when the create's answer and the rekey both arrive", async () => {
    await markWhenCreated(st(), STUB, Promise.resolve(ID));
    st().resolveSessionId(STUB, ID);
    await later();
    expect(calls.filter((c) => c.action === "markTemporary")).toHaveLength(1);
  });

  it("tells a refused mark through the registered reporter and still spends the intent", async () => {
    const told: unknown[] = [];
    setTemporaryMarkFailureReporter((e) => told.push(e));
    st()._clearDispatch(owner);
    st()._setDispatch(async () => { throw new Error("[CONVEX M(dispatch:dispatch)] Uncaught Error: Only a private session can be temporary"); }, { owner });
    await markWhenCreated(st(), STUB, Promise.resolve(ID));
    st().resolveSessionId(STUB, ID);
    await later();
    expect(told).toHaveLength(1);
    expect(String(told[0])).toMatch(/Only a private session/);
    expect((st().sessions[ID] as any)?._postCreateTemporary).toBeFalsy();
    expect(st().temporarySessions[ID]).toBeUndefined();
  });
});

describe("the times of an expired session", () => {
  const owner = {};
  afterEach(() => st()._clearDispatch(owner));

  it("are the server's once they arrive, through a revival and a second expiry", async () => {
    st()._setDispatch(async () => ({ status: "expired" }), { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: { _id: ID } }, conversations: { [ID]: { _id: ID } } } as any);
    await st().deleteTemporaryNow(ID);
    const painted = st().temporarySessions[ID].delete_at!;
    const first = painted + 3_000;
    st().syncTable("temporarySessions", [row({ phase: "expired", expired_at: first - 24 * 60 * 60_000, delete_at: first })] as any);
    expect(st().temporarySessions[ID].delete_at).toBe(first);
    st().syncTable("temporarySessions", [row({ phase: "active" })] as any);
    expect(st().temporarySessions[ID].phase).toBe("active");
    const second = first + 6 * 60 * 60_000;
    st().syncTable("temporarySessions", [row({ phase: "expired", expired_at: second - 24 * 60 * 60_000, delete_at: second })] as any);
    expect(st().temporarySessions[ID].delete_at).toBe(second);
  });
});

describe("Delete now on the session that is open", () => {
  const OTHER = "k17otherconversationid0000000";
  const owner = {};
  afterEach(() => st()._clearDispatch(owner));

  it("stays on the session while the server has not answered, and moves on once it accepted, as Delete for good does", async () => {
    st()._setDispatch(async () => ({ status: "expired" }), { owner });
    const rows = (id: string, at: number) => ({ _id: id, session_id: id, title: id, agent_type: "claude_code", updated_at: at, started_at: at, message_count: 3, is_idle: true });
    useInboxStore.setState({
      temporarySessions: { [ID]: row() }, pending: {},
      sessions: { [ID]: rows(ID, 2000), [OTHER]: rows(OTHER, 1000) }, conversations: { [ID]: { _id: ID }, [OTHER]: { _id: OTHER } },
    } as any);
    open(ID);
    const write = st().deleteTemporaryNow(ID);
    // Painted hidden, but the view is where it was: a refusal is read over this session.
    expect(st().currentSessionId).toBe(ID);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    await write;
    expect(st().currentSessionId).toBe(ID);
    st().leaveDeletedSession(ID);
    expect(st().currentSessionId).not.toBe(ID);
  });

  it("leaves nothing to move when the person has walked to another session by the time it was accepted", async () => {
    st()._setDispatch(async () => ({ status: "expired" }), { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: { _id: ID }, [OTHER]: { _id: OTHER } }, conversations: {} } as any);
    open(ID);
    const write = st().deleteTemporaryNow(ID);
    open(OTHER);
    await write;
    st().leaveDeletedSession(ID);
    expect(st().currentSessionId).toBe(OTHER);
  });

  it("leaves the selection alone when another session is open", async () => {
    st()._setDispatch(async () => ({ status: "expired" }), { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: { _id: ID }, [OTHER]: { _id: OTHER } }, conversations: {} } as any);
    open(OTHER);
    await st().deleteTemporaryNow(ID);
    expect(st().currentSessionId).toBe(OTHER);
  });
});

describe("a temporary stub's create", () => {
  const STUB = "tempstub1";
  const stubWith = (fields: Record<string, unknown>) =>
    useInboxStore.setState({ sessions: { [STUB]: { _id: STUB, agent_type: "claude_code", project_path: "/work/app", git_root: "/work/app", ...fields } } } as any);
  const teamFields = (o: any) => ({ private: o.private, team: o.team, team_visibility: o.team_visibility });
  const PRIVATE = { private: true, team: undefined, team_visibility: undefined };
  // The actions these tests replace come back as they were: the files that run after this one use the real ones.
  const real = { createSession: st().createSession, markTemporary: st().markTemporary };
  afterEach(() => useInboxStore.setState(real as any));

  it("is private and names no team, whatever sharing was picked (the folder rule would share it, and the mark would then be refused)", () => {
    stubWith({ _temporary: true });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual(PRIVATE);
    stubWith({ _temporary: true, _visibility: "summary" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual(PRIVATE);
    stubWith({ _temporary: true, _visibility: "full" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual(PRIVATE);
    stubWith({ _temporary: true, _team: "team" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual(PRIVATE);
  });

  it("a create re-issued from a stub that only carries the intent (the phone's sheet, a first create that did not answer) stays private in a team-shared folder", () => {
    for (const picks of [{}, { _visibility: "summary" }, { _visibility: "full" }, { _team: "team" }, { _team: "team", _visibility: "full" }]) {
      stubWith({ _postCreateTemporary: true, ...picks });
      expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual(PRIVATE);
    }
  });

  it("leaves an ordinary stub's picks as they were", () => {
    stubWith({ _visibility: "summary" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: undefined, team: undefined, team_visibility: "summary" });
    stubWith({ _team: "team" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: undefined, team: true, team_visibility: undefined });
  });

  it("the switch reads on from either mark, and turning it off takes both away", () => {
    expect(isTemporaryStub({ _temporary: true })).toBe(true);
    expect(isTemporaryStub({ _postCreateTemporary: true })).toBe(true);
    expect(isTemporaryStub({})).toBe(false);
    expect(isTemporaryStub(undefined)).toBe(false);
    stubWith({ _temporary: true, _postCreateTemporary: true });
    st().setStubTemporary(STUB, false);
    expect(isTemporaryStub(st().sessions[STUB] as any)).toBe(false);
  });

  it("a hosted agent's create ignores a Temporary flag left on the stub, and marks nothing", async () => {
    const created: any[] = [];
    const marked: string[] = [];
    useInboxStore.setState({
      sessions: { [STUB]: { _id: STUB, agent_type: "codecast", _temporary: true } },
      createSession: async (o: any) => { created.push(o); return ID; },
      markTemporary: async (id: string) => { marked.push(id); },
    } as any);
    await st().createSessionFromStub(STUB);
    await tick();
    expect(created).toHaveLength(1);
    expect(marked).toEqual([]);
  });

  it("the composer's create marks the new session once it has an id, for the switch and for an intent left by an earlier create", async () => {
    for (const fields of [{ _temporary: true }, { _postCreateTemporary: true }]) {
      const created: any[] = [];
      const marked: string[] = [];
      stubWith(fields);
      useInboxStore.setState({
        createSession: async (o: any) => { created.push(o); return ID; },
        markTemporary: async (id: string) => { marked.push(id); },
      } as any);
      await st().createSessionFromStub(STUB);
      await later();
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ private: true });
      expect(marked).toEqual([ID]);
    }
  });
});

describe("the Temporary intent on a session row", () => {
  const owner = {};
  let calls: Array<{ action: string; args: any[] }>;
  beforeEach(() => {
    calls = [];
    useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: {}, conversations: {} } as any);
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return null; }, { owner });
  });
  afterEach(() => { st()._clearDispatch(owner); setTemporaryMarkFailureReporter(() => {}); });

  it("is picked up after a reload: a row that already has its real id and still holds the intent is marked", async () => {
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, _postCreateTemporary: true } } } as any);
    st().resumePostCreateSessionIntents();
    await later();
    expect(calls.filter((c) => c.action === "markTemporary")).toEqual([{ action: "markTemporary", args: [ID] }]);
    expect((st().sessions[ID] as any)._postCreateTemporary).toBeFalsy();
  });

  it("survives the server's own push of the row, which never carries it", () => {
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, session_id: ID, title: "One-off", _postCreateTemporary: true } } } as any);
    st().syncTable("sessions", [{ _id: ID, session_id: ID, title: "One-off question", updated_at: 5 }] as any);
    expect((st().sessions[ID] as any).title).toBe("One-off question");
    expect((st().sessions[ID] as any)._postCreateTemporary).toBe(true);
  });
});

// An intent that outlives the person's choice would delete a session they asked to keep: the marks sit on the session's row in both
// lists (the create stamps both), so a choice that clears one list leaves the other to a re-issued create or a reload.
describe("a Temporary intent the person turned off", () => {
  const STUB = "offstub1";
  const owner = {};
  let calls: Array<{ action: string; args: any[] }>;
  const real = { createSession: st().createSession };
  const seedStub = (fields: Record<string, unknown> = {}, agent = "claude_code") =>
    useInboxStore.setState({
      temporarySessions: {}, pending: {},
      sessions: { [STUB]: { _id: STUB, session_id: STUB, agent_type: agent, ...fields } },
      conversations: { [STUB]: { _id: STUB, session_id: STUB, agent_type: agent, ...Object.fromEntries(Object.entries(fields).filter(([k]) => k !== "_temporary")) } },
    } as any);
  const marks = () => calls.filter((c) => c.action === "markTemporary");
  const marksOn = (id: string) => [(st().sessions[id] as any), (st().conversations[id] as any)].map((r) => r && { t: r._temporary, p: r._postCreateTemporary });
  beforeEach(() => {
    calls = [];
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return null; }, { owner });
  });
  afterEach(() => { st()._clearDispatch(owner); useInboxStore.setState(real as any); setTemporaryMarkFailureReporter(() => {}); });

  it("clears the create's mark on both lists, so the session the stub becomes is never marked", async () => {
    seedStub({ _temporary: true });
    await expect(markWhenCreated(st(), STUB, Promise.reject(new Error("parked")))).rejects.toThrow("parked");
    await later();
    expect(marksOn(STUB)).toEqual([{ t: true, p: true }, { t: undefined, p: true }]);
    st().setStubTemporary(STUB, false);
    expect(marksOn(STUB)).toEqual([{ t: false, p: false }, { t: undefined, p: false }]);
    st().resolveSessionId(STUB, ID);
    st().resumePostCreateSessionIntents();
    await later();
    expect(marks()).toEqual([]);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  it("a create re-issued after the switch went off is an ordinary one: not private, not marked", async () => {
    const created: any[] = [];
    seedStub({ _temporary: true });
    await expect(markWhenCreated(st(), STUB, Promise.reject(new Error("parked")))).rejects.toThrow();
    st().setStubTemporary(STUB, false);
    useInboxStore.setState({ createSession: async (o: any) => { created.push(o); return ID; } } as any);
    await st().createSessionFromStub(STUB);
    await later();
    expect(created[0].private).toBeUndefined();
    expect(marks()).toEqual([]);
  });

  it("the hosted assistant's create drops the intent on both lists, so the session it becomes is never marked", async () => {
    seedStub({ _temporary: true, _postCreateTemporary: true }, "codecast");
    const created: any[] = [];
    useInboxStore.setState({ createSession: async (o: any) => { created.push(o); return ID; } } as any);
    await st().createSessionFromStub(STUB);
    expect(created).toHaveLength(1);
    expect(marksOn(STUB)).toEqual([{ t: false, p: false }, { t: undefined, p: false }]);
    st().resolveSessionId(STUB, ID);
    st().resumePostCreateSessionIntents();
    await later();
    expect(marks()).toEqual([]);
  });

  it("a create that answers after the switch went off marks nothing", async () => {
    seedStub({ _temporary: true });
    let answer!: (id: string) => void;
    const marked = markWhenCreated(st(), STUB, new Promise<string>((r) => { answer = r; }));
    st().setStubTemporary(STUB, false);
    answer(ID);
    await marked;
    await later();
    expect(marks()).toEqual([]);
  });

  it("a mark whose intent another path already spent is not sent a second time", async () => {
    seedStub({ _temporary: true });
    let answer!: (id: string) => void;
    const marked = markWhenCreated(st(), STUB, new Promise<string>((r) => { answer = r; }));
    st().resolveSessionId(STUB, ID);
    await later();
    expect(marks()).toHaveLength(1);
    answer(ID);
    await marked;
    await later();
    expect(marks()).toHaveLength(1);
  });
});
