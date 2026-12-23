import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";

// A Delete now the server has not answered after DELETE_NOW_GIVE_UP_MS: the press says there is no answer (the session is deleted only
// if the request got through), leaves the paint alone, and the answer that comes later is told like any answer nobody waits for. Run
// through the real binding and the store, since the pieces are in four files.
const errors: Array<[string, string | undefined]> = [];
const plain: string[] = [];
const deleted: Array<[string, string | undefined]> = [];
const real = { ...(await import("sonner")) };
mock.module("sonner", () => ({
  ...real,
  toast: Object.assign((m: string) => { plain.push(m); }, {
    error: (m: string, o?: { description?: string }) => { errors.push([m, o?.description]); },
    success: (m: string, o?: { action?: { label: string } }) => { deleted.push([m, o?.action?.label]); },
  }),
}));
const { useInboxStore } = await import("../inboxStore");
const { declareViewNav } = await import("../viewNav");
const { applyDispatchFailure } = await import("../../lib/dispatchBinding");
const { makeAppDispatch } = await import("../../lib/hostedKick");
const { DELETE_NOW_GIVE_UP_MS, NoAnswerError, setDeleteNowFailureReporter, settledDeleteNow } = await import("../temporaryDelete");
const { registerReviewWindow } = await import("../temporaryReview");

const ID = "k17temporaryconversationid000000";
const st = () => useInboxStore.getState() as any;
const row = (o: any = {}) => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, rev: 1, ...o });
const sessionRow = (o: any = {}) => ({ _id: ID, session_id: ID, title: "One-off", agent_type: "claude_code", updated_at: 2000, ...o });
const OTHER = "k18otherconversationid0000000000";
const baseline = () => {
  useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: sessionRow(), [OTHER]: sessionRow({ _id: OTHER, session_id: OTHER, updated_at: 1000 }) }, conversations: { [ID]: { _id: ID }, [OTHER]: { _id: OTHER } }, lastDispatchFailure: null } as any);
  declareViewNav("gesture");
  useInboxStore.setState({ currentSessionId: ID } as any);
};
const push = (temp: any[], hid: number | null) => { st().syncTable("sessions", [sessionRow({ temporary_expired_at: hid })]); st().syncTable("conversations", [{ _id: ID, temporary_expired_at: hid }]); st().syncTable("temporarySessions", temp); };
const view = () => ({ phase: st().temporarySessions[ID]?.phase, hid: st().sessions[ID]?.temporary_expired_at ?? null, current: st().currentSessionId });
const owner = {};
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const NO_ANSWER = "No answer yet. The session is deleted only if the request got through";

describe("a Delete now with no answer", () => {
  let answers: Array<{ ok: (v: unknown) => void; fail: (e: unknown) => void }> = [];
  beforeEach(() => {
    baseline(); errors.length = 0; plain.length = 0; deleted.length = 0; answers = [];
    jest.useFakeTimers();
    st()._setDispatch(makeAppDispatch(async () => new Promise((ok, fail) => { answers.push({ ok, fail }); }), async () => {}), { owner });
    st()._setDispatchError(applyDispatchFailure);
  });
  afterEach(() => { jest.useRealTimers(); st()._clearDispatch(owner); setDeleteNowFailureReporter(null); });
  // A press that waits the whole limit: what its caller's catch is handed.
  const press = async () => {
    const p = settledDeleteNow(st(), ID).then(() => "answered", (e: any) => e);
    await tick();
    return { done: async () => { jest.advanceTimersByTime(DELETE_NOW_GIVE_UP_MS + 5); const r = await p; await tick(); return r; } };
  };

  it("stops waiting with a line that says there is no answer, and leaves the paint where it is", async () => {
    const e = await (await press()).done();
    expect(e).toBeInstanceOf(NoAnswerError);
    expect(e.message).toBe(NO_ANSWER);
    expect(view().phase).toBe("expired");
    // A feed push before the answer carries the old row, and the paint (its lock is not acked yet) holds.
    push([row()], null);
    expect(view().phase).toBe("expired");
  });

  it("a late 'stale' is told with the session's name, and takes the paint back", async () => {
    await (await press()).done();
    answers[0].ok({ status: "stale", rev: 1 }); await tick();
    expect(errors).toEqual([["Not deleted: One-off", "Delete now needs a connection"]]);
    // The hiding is taken back, and the feed's next push brings the row back as it is.
    push([row()], null);
    expect(view()).toMatchObject({ phase: "active", hid: null });
  });

  it("a late 'expired' is told with Undo, and the view leaves a session that went", async () => {
    await (await press()).done();
    answers[0].ok({ status: "expired", rev: 2, delete_at: 9 }); await tick();
    expect(deleted).toEqual([["Deleted: One-off", "Undo"]]);
    expect(view().current).not.toBe(ID);
    expect(view().phase).toBe("expired");
  });

  it("an answer settles its own press: the first press's late refusal leaves the second one's paint alone", async () => {
    await (await press()).done();
    // The row came back (a push once its first paint was unlocked), and the person presses again.
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {} } as any);
    const second = settledDeleteNow(st(), ID).then((v: any) => v.status, (e: any) => e.message); await tick();
    answers[0].ok({ status: "stale", rev: 1 }); await tick();
    push([row()], null);
    expect(view().phase).toBe("expired");
    answers[1].ok({ status: "expired", rev: 2, delete_at: 9 });
    expect(await second).toBe("expired");
  });

  it("a send that fails after the press stopped waiting is told once, by the binding", async () => {
    const said: string[] = [];
    setDeleteNowFailureReporter((w) => said.push(w));
    await (await press()).done();
    answers[0].fail(new Error("Network connection lost")); await tick(); jest.runOnlyPendingTimers(); await tick();
    expect(said).toEqual(["The server could not delete this session. Try again"]);
    push([row()], null);
    expect(view().phase).toBe("active");
  });
});

describe("a failed send of Delete now", () => {
  beforeEach(() => { baseline(); errors.length = 0; });
  afterEach(() => { st()._clearDispatch(owner); });
  const failWith = async (message: string) => {
    st()._setDispatch(makeAppDispatch(async () => { throw new Error(message); }, async () => {}), { owner });
    st()._setDispatchError(applyDispatchFailure);
    const e: any = await settledDeleteNow(st(), ID).catch((x: any) => x);
    await tick();
    return e.message as string;
  };

  it("with the connection up says the server could not delete it, and the failure surface says nothing more", async () => {
    expect(await failWith("[CONVEX M(dispatch:dispatch)] [Request ID: abc] Server Error\nYour request couldn't be completed. Try again later.")).toBe("The server could not delete this session. Try again");
    expect(st().lastDispatchFailure).toBeNull();
  });

  it("with the connection down says it needs one", async () => {
    const off = registerReviewWindow(ID, { read: async () => null, shown: () => [], put: () => {}, connected: () => false });
    // Down before the press: the press refuses before it sends. Down after it (the send fails on the way) gives the same words.
    st()._setDispatch(makeAppDispatch(async () => { throw new Error("Network connection lost"); }, async () => {}), { owner });
    const e: any = await settledDeleteNow(st(), ID, () => true).catch((x: any) => x);
    off();
    expect(e.message).toBe("Delete now needs a connection");
  });
});
