import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createOptionsFromStub, useInboxStore } from "../inboxStore";
import { startedTemporary } from "../temporarySlice";
import { settledDeleteNow } from "../temporaryDelete";
import type { TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

// The controls of a temporary session in the store: each paints the draft in the same tick and rides dispatch to the side effect
// of the same name (convex/dispatchSettings.ts); a refusal rolls the draft back; a new-session stub with its Temporary switch on is
// marked once its create has a real id.
const ID = "k17temporaryconversationid000000";
const row = (over: Partial<TemporaryRow> = {}): TemporaryRow => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, ...over });
const st = () => useInboxStore.getState();
const tick = () => new Promise((r) => setTimeout(r, 0));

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
    st()._setDispatch(async (action: string, args: any[]) => {
      calls.push({ action, args });
      return answer(action);
    }, { owner });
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
    const store = { markTemporary: async (id: string) => { marked.push(id); } };
    expect(await startedTemporary(store, { _temporary: true }, Promise.resolve(ID))).toBe(ID);
    await tick();
    expect(marked).toEqual([ID]);
    await startedTemporary(store, {}, Promise.resolve("k17other"));
    await startedTemporary(store, undefined, Promise.resolve("k17other"));
    await tick();
    expect(marked).toEqual([ID]);
  });

  it("a create that fails marks nothing, and the stub switch is local to a stub", async () => {
    const marked: string[] = [];
    const store = { markTemporary: async (id: string) => { marked.push(id); } };
    await expect(startedTemporary(store, { _temporary: true }, Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(marked).toEqual([]);
    useInboxStore.setState({ sessions: { stubabc: { _id: "stubabc" } } } as any);
    st().setStubTemporary("stubabc", true);
    expect((st().sessions.stubabc as any)._temporary).toBe(true);
    st().setStubTemporary("stubabc", false);
    expect((st().sessions.stubabc as any)._temporary).toBeUndefined();
    useInboxStore.setState({ sessions: { [ID]: { _id: ID } } } as any);
    st().setStubTemporary(ID, true);
    expect((st().sessions[ID] as any)._temporary).toBeUndefined();
  });
});

describe("a temporary stub's create", () => {
  const STUB = "tempstub1";
  const stubWith = (fields: Record<string, unknown>) =>
    useInboxStore.setState({ sessions: { [STUB]: { _id: STUB, agent_type: "claude_code", project_path: "/work/app", git_root: "/work/app", ...fields } } } as any);
  const teamFields = (o: any) => ({ private: o.private, team: o.team, team_visibility: o.team_visibility });

  it("is private and names no team, whatever sharing was picked (the folder rule would share it, and the mark would then be refused)", () => {
    stubWith({ _temporary: true });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: true, team: undefined, team_visibility: undefined });
    stubWith({ _temporary: true, _visibility: "summary" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: true, team: undefined, team_visibility: undefined });
    stubWith({ _temporary: true, _visibility: "full" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: true, team: undefined, team_visibility: undefined });
    stubWith({ _temporary: true, _team: "team" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: true, team: undefined, team_visibility: undefined });
  });

  it("leaves an ordinary stub's picks as they were", () => {
    stubWith({ _visibility: "summary" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: undefined, team: undefined, team_visibility: "summary" });
    stubWith({ _team: "team" });
    expect(teamFields(createOptionsFromStub(st(), STUB))).toEqual({ private: undefined, team: true, team_visibility: undefined });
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
});
