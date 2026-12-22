import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { markPostCreate, markWhenCreated, setTemporaryMarkFailureReporter } from "../temporarySlice";
import { makeDispatchBinding } from "../../lib/dispatchBinding";
import { temporaryErrorText } from "../../lib/temporaryErrors";
import { setFollowerTee } from "../syncReplication";
import { applyMutAsHost, recordingFollowerTee } from "./replicationTestKit";
import type { TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

// The press of a button travels with the write (convex lib/temporaryPress): made when it is pressed, returned from the action as its
// result, which the engine keeps unchanged in the outbox. And the Temporary intent a person turned off reaches the sync host too.
const ID = "k17temporaryconversationid000000";
const st = () => useInboxStore.getState();
const row = (over: Partial<TemporaryRow> = {}): TemporaryRow => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, ...over });
const tick = () => new Promise((r) => setTimeout(r, 0));
const later = async () => { for (let i = 0; i < 12; i++) await tick(); };
const owner = {};

type Sent = { action: string; args: any[]; result: any };

describe("the press travels with the write", () => {
  let sent: Sent[];
  beforeEach(() => {
    sent = [];
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: { _id: ID, title: "x" } }, conversations: { [ID]: { _id: ID } } } as any);
    st()._setDispatch(async (action: string, args: any[], _patches: any, result: any) => { sent.push({ action, args, result }); return null; }, { owner });
  });
  afterEach(() => st()._clearDispatch(owner));

  it("Make temporary, Keep and Delete now each send an id of their own and no time", async () => {
    useInboxStore.setState({ temporarySessions: {} } as any);
    await st().markTemporary(ID);
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    await st().deleteTemporaryNow(ID);
    await st().keepTemporary(ID);
    expect(sent.map((s) => s.action)).toEqual(["markTemporary", "deleteTemporaryNow", "keepTemporary"]);
    for (const s of sent) {
      expect(typeof s.result.press.id).toBe("string");
      expect(s.result.press).not.toHaveProperty("at");
    }
    expect(new Set(sent.map((s) => s.result.press.id)).size).toBe(3);
  });

  it("each names the server values the window holds: the Keep it saw, the messages and the revival", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { ...row({ phase: "kept" }), kept_at: 4242 } }, sessions: { [ID]: { _id: ID, message_count: 9 } } } as any);
    await st().markTemporary(ID);
    expect(sent[0].result.press).toMatchObject({ kept: 4242 });
    useInboxStore.setState({ temporarySessions: { [ID]: row({ revived_at: 777 }) } } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[1].result.press).toMatchObject({ messages: 9, revived: 777 });
  });

  it("a value the window does not hold is sent as none, never as a number that could pass for 'nothing changed'", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, sessions: {}, conversations: {} } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[0].result.press).toMatchObject({ messages: null, revived: null });
    // A session row without a count holds none yet: 0, which the server reads as less than it has.
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, sessions: { [ID]: { _id: ID } } } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[1].result.press).toMatchObject({ messages: 0 });
    useInboxStore.setState({ temporarySessions: {} } as any);
    await st().markTemporary(ID);
    expect(sent[2].result.press).toMatchObject({ kept: null });
  });

  // A press carries no time, so a device clock that is right, fast or slow makes the same press: only its id differs.
  for (const [label, skew] of [["right", 0], ["10 s fast", 10_000], ["3 h fast", 3 * 3600_000], ["3 h slow", -3 * 3600_000]] as const) {
    it(`the press is the same on a clock that is ${label}`, async () => {
      const real = Date.now;
      Date.now = () => real() + skew;
      try {
        useInboxStore.setState({ temporarySessions: { [ID]: { ...row({ phase: "kept" }), kept_at: 4242 } }, sessions: { [ID]: { _id: ID, message_count: 9 } } } as any);
        await st().markTemporary(ID);
        useInboxStore.setState({ temporarySessions: { [ID]: row({ revived_at: 777 }) } } as any);
        await st().deleteTemporaryNow(ID);
      } finally { Date.now = real; }
      const strip = (p: any) => { const { id: _id, after: _after, ...rest } = p; return rest; };
      expect(sent.map((s) => strip(s.result.press))).toEqual([{ kept: 4242 }, { messages: 9, revived: 777 }]);
    });
  }

  it("a Delete now with nothing to expire still sends its press, so the server can tell a replay from a new press", async () => {
    useInboxStore.setState({ temporarySessions: {} } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[0].result.press.id).toBeTruthy();
  });
});

// The outbox sends an unanswered write again with what it stored: the press must be what the first send carried, not a new one.
describe("a write sent again through the real outbox", () => {
  const outbox = new Map<string, any>();
  beforeEach(() => {
    outbox.clear();
    useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [ID]: { _id: ID, title: "x" } }, conversations: { [ID]: { _id: ID } } } as any);
    (st() as any)._setOutbox(
      async (e: any) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
  });
  afterEach(() => st()._clearDispatch(owner));

  for (const action of ["markTemporary", "keepTemporary", "deleteTemporaryNow"] as const) it(`${action}: the send after a lost response carries the first press, unchanged`, async () => {
    const sends: Sent[] = [];
    if (action !== "markTemporary") useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    // The first send never answers (the response was lost), then the window comes back with a new binding and the outbox drains.
    st()._setDispatch(async (a: string, args: any[], _p: any, result: any) => { sends.push({ action: a, args, result }); return new Promise(() => {}); }, { owner });
    void st()[action](ID).catch(() => undefined);
    await later();
    expect(sends).toHaveLength(1);
    const first = sends[0].result.press;
    await new Promise((r) => setTimeout(r, 15));
    st()._setDispatch(async (a: string, args: any[], _p: any, result: any) => { sends.push({ action: a, args, result }); return null; }, { owner });
    (st() as any)._drainOutbox();
    await later();
    expect(sends.length).toBeGreaterThan(1);
    expect(sends[sends.length - 1].action).toBe(action);
    expect(sends[sends.length - 1].result.press).toEqual(first);
  });
});

// The Temporary intent lives on the stub's rows in both lists, in every window. A follower's write of it reaches the host only when
// offered, and the host keeps a field a row it receives lacks, so only a written false turns it off.
describe("a Temporary intent turned off in a follower window", () => {
  const STUB = "followoff1";
  let calls: Array<{ action: string; args: any[] }>;
  const seed = (agent = "claude_code") => useInboxStore.setState({
    temporarySessions: {}, pending: {},
    sessions: { [STUB]: { _id: STUB, session_id: STUB, agent_type: agent, _temporary: true, _postCreateTemporary: true } },
    conversations: { [STUB]: { _id: STUB, session_id: STUB, agent_type: agent, _postCreateTemporary: true } },
  } as any);
  const marks = () => calls.filter((c) => c.action === "markTemporary");
  const flags = () => [st().sessions[STUB] as any, st().conversations[STUB] as any].map((r) => r && { t: r._temporary, p: r._postCreateTemporary });
  const real = { createSession: st().createSession };
  beforeEach(() => {
    calls = [];
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return null; }, { owner });
  });
  afterEach(() => { setFollowerTee(st(), null); st()._clearDispatch(owner); useInboxStore.setState(real as any); setTemporaryMarkFailureReporter(() => {}); });

  const followerDoes = async (turnOff: () => Promise<unknown> | void) => {
    const muts: any[] = [];
    seed();
    setFollowerTee(st(), recordingFollowerTee(muts));
    try { await turnOff(); await later(); } finally { setFollowerTee(st(), null); }
    return muts.filter((m) => m.type === "mut");
  };
  /** The sync host: it holds the intent the follower had, hears the follower's writes, then the session's real id arrives. */
  const hostHears = async (muts: any[]) => {
    seed();
    for (const m of muts) applyMutAsHost(m.updates);
    const heard = flags();
    st().resolveSessionId(STUB, ID);
    st().resumePostCreateSessionIntents();
    await later();
    return heard;
  };

  it("turning the switch off: the host's copy goes off on both lists and its create marks nothing", async () => {
    const muts = await followerDoes(() => st().setStubTemporary(STUB, false));
    expect(muts.length).toBeGreaterThan(0);
    expect(await hostHears(muts)).toEqual([{ t: false, p: false }, { t: undefined, p: false }]);
    expect(marks()).toEqual([]);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  it("leaving for the hosted assistant: the host's copy goes off the same way", async () => {
    const muts = await followerDoes(async () => {
      seed("codecast");
      useInboxStore.setState({ createSession: async () => ID } as any);
      await st().createSessionFromStub(STUB);
    });
    expect(muts.length).toBeGreaterThan(0);
    const heard = await hostHears(muts);
    expect(heard).toEqual([{ t: false, p: false }, { t: undefined, p: false }]);
    expect(marks()).toEqual([]);
  });

  it("the intent a mark spent: the host does not mark the same session again when its own create answers", async () => {
    const muts = await followerDoes(async () => { st().clearPostCreateTemporary(STUB); });
    expect(await hostHears(muts)).toEqual([{ t: false, p: false }, { t: undefined, p: false }]);
    expect(marks()).toEqual([]);
  });

  it("a host row with a newer title keeps it: the follower sends the two intent fields of the session row, never the row", async () => {
    const muts = await followerDoes(() => st().setStubTemporary(STUB, false));
    const sessionsMut = muts.flatMap((m) => m.updates).find((u: any) => u.key === "sessions");
    expect(sessionsMut.fields).toEqual({ [STUB]: { _temporary: false, _postCreateTemporary: false } });
    seed();
    useInboxStore.setState({
      sessions: { [STUB]: { _id: STUB, session_id: STUB, agent_type: "claude_code", _temporary: true, _postCreateTemporary: true, title: "the newer title" } },
    } as any);
    for (const m of muts) applyMutAsHost(m.updates);
    expect((st().sessions[STUB] as any).title).toBe("the newer title");
    expect(flags()[0]).toEqual({ t: false, p: false });
    // The conversations list is a meta key: the engine mirrors it as a whole value by design, so its row is not field by field.
    expect(flags()[1]).toEqual({ t: undefined, p: false });
  });

  it("nothing was on: a follower tells the host nothing", async () => {
    useInboxStore.setState({ sessions: { [STUB]: { _id: STUB, session_id: STUB, agent_type: "claude_code" } }, conversations: { [STUB]: { _id: STUB } } } as any);
    const muts: any[] = [];
    setFollowerTee(st(), recordingFollowerTee(muts));
    try { st().setStubTemporary(STUB, false); await later(); } finally { setFollowerTee(st(), null); }
    expect(muts.filter((m) => m.type === "mut")).toEqual([]);
  });
});

describe("the switch turned off and on again while the create is in flight", () => {
  const STUB = "flicker1";
  let calls: Array<{ action: string; args: any[] }>;
  beforeEach(() => {
    calls = [];
    useInboxStore.setState({
      temporarySessions: {}, pending: {},
      sessions: { [STUB]: { _id: STUB, session_id: STUB, agent_type: "claude_code", _temporary: true } },
      conversations: { [STUB]: { _id: STUB, session_id: STUB, agent_type: "claude_code" } },
    } as any);
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return null; }, { owner });
  });
  afterEach(() => { st()._clearDispatch(owner); setTemporaryMarkFailureReporter(() => {}); });

  it("the session is still marked: the switch reads on, so it must be", async () => {
    let answer!: (id: string) => void;
    const marked = markWhenCreated(st(), STUB, new Promise<string>((r) => { answer = r; }));
    st().setStubTemporary(STUB, false);
    st().setStubTemporary(STUB, true);
    answer(ID);
    await marked;
    await later();
    expect(calls.filter((c) => c.action === "markTemporary")).toEqual([{ action: "markTemporary", args: [ID] }]);
  });
});

// The press names the last one this window sent for the session, so the server tells a press after the window's own Keep from an
// old one without a clock (convex lib/temporaryPress).
describe("a press names the last press this window sent for the session", () => {
  const A = "k17chainaconversationid00000000";
  const OTHER = "k17otherconversationid0000000000";
  let sent: Sent[];
  beforeEach(() => {
    sent = [];
    useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [A]: { _id: A }, [OTHER]: { _id: OTHER } }, conversations: { [A]: { _id: A }, [OTHER]: { _id: OTHER } } } as any);
    st()._setDispatch(async (action: string, args: any[], _p: any, result: any) => { sent.push({ action, args, result }); return null; }, { owner });
  });
  afterEach(() => st()._clearDispatch(owner));

  it("mark, Keep, mark: each names the one before it, and another session starts a chain of its own", async () => {
    await st().markTemporary(A);
    await st().keepTemporary(A);
    await st().markTemporary(OTHER);
    await st().markTemporary(A);
    const [m1, k1, other, m2] = sent.map((s) => s.result.press);
    expect(m1.after).toBeUndefined();
    expect(k1.after).toBe(m1.id);
    expect(other.after).toBeUndefined();
    expect(m2.after).toBe(k1.id);
  });

  // Keep, then Make temporary, both while offline: the outbox sends them again with what it stored, the chain unchanged.
  it("both pressed offline and drained together: the stored presses still chain", async () => {
    const outbox = new Map<string, any>();
    (st() as any)._setOutbox(
      async (e: any) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    const first: Sent[] = [];
    st()._setDispatch(async (a: string, args: any[], _p: any, result: any) => { first.push({ action: a, args, result }); return new Promise(() => {}); }, { owner });
    void st().keepTemporary(ID).catch(() => undefined);
    void st().markTemporary(ID).catch(() => undefined);
    await later();
    await new Promise((r) => setTimeout(r, 15));
    const drained: Sent[] = [];
    st()._setDispatch(async (a: string, args: any[], _p: any, result: any) => { drained.push({ action: a, args, result }); return null; }, { owner });
    (st() as any)._drainOutbox();
    await later();
    const keep = drained.find((d) => d.action === "keepTemporary")!;
    const mark = drained.find((d) => d.action === "markTemporary")!;
    expect(mark.result.press.after).toBe(keep.result.press.id);
    expect(keep.result.press).toEqual(first.find((d) => d.action === "keepTemporary")!.result.press);
    expect(mark.result.press).toEqual(first.find((d) => d.action === "markTemporary")!.result.press);
  });
});

describe("a Make temporary the server ignored", () => {
  let told: unknown[];
  beforeEach(() => {
    told = [];
    setTemporaryMarkFailureReporter((e) => told.push(temporaryErrorText(e)));
    useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [ID]: { _id: ID } }, conversations: { [ID]: { _id: ID } } } as any);
  });
  afterEach(() => { st()._clearDispatch(owner); setTemporaryMarkFailureReporter(() => {}); });
  const answers = (answer: unknown) => st()._setDispatch(makeDispatchBinding(async () => answer), { owner });

  it("kept again since the person looked: the row holds that Keep, the person reads one line, and the next press names it", async () => {
    answers({ phase: "permanent", ignored: true, reason: "kept", kept_at: 777 });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", kept_at: 777 });
    expect(told).toEqual(["it was kept on another device"]);
    const sent: any[] = [];
    st()._setDispatch(async (_a: string, _args: any[], _p: any, result: any) => { sent.push(result); return { phase: "active" }; }, { owner });
    await st().markTemporary(ID);
    expect(sent[0].press.kept).toBe(777);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
  });

  it("the server holds the session in another phase: the painted row stays, whatever the reason", async () => {
    answers({ phase: "active", ignored: true, reason: "kept", kept_at: 777 });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
  });

  it("as a replay: the painted row goes and nobody is told", async () => {
    answers({ phase: "permanent", ignored: true, reason: "replay" });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(told).toEqual([]);
  });

  it("applied: nothing is told", async () => {
    answers({ phase: "active" });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(told).toEqual([]);
  });
});

// The mark after a create, once however many paths reach the real id: its intent is spent on every row that held it, the stub's too
// (a switch turned off before the rekey cleared it there), whether the mark applied or was refused.
describe("markPostCreate clears the intent on the stub's row", () => {
  const STUB = "stubrow01";
  const rows = () => [st().sessions[STUB] as any, st().sessions[ID] as any, st().conversations[STUB] as any, st().conversations[ID] as any].map((r) => r?._postCreateTemporary);
  beforeEach(() => {
    useInboxStore.setState({
      temporarySessions: {}, pending: {},
      sessions: { [STUB]: { _id: STUB, _postCreateTemporary: true }, [ID]: { _id: ID } },
      conversations: { [STUB]: { _id: STUB, _postCreateTemporary: true }, [ID]: { _id: ID } },
    } as any);
  });
  afterEach(() => { st()._clearDispatch(owner); setTemporaryMarkFailureReporter(() => {}); });

  it("after the mark applied", async () => {
    st()._setDispatch(async () => ({ phase: "active" }), { owner });
    await markPostCreate(st(), ID, [STUB]);
    expect(rows()).toEqual([false, undefined, false, undefined]);
  });

  it("after it was refused, which is told", async () => {
    const told: unknown[] = [];
    setTemporaryMarkFailureReporter((e) => told.push(temporaryErrorText(e)));
    st()._setDispatch(async () => { throw new Error("Uncaught Error: Only a private session can be temporary"); }, { owner });
    await markPostCreate(st(), ID, [STUB]);
    expect(rows()).toEqual([false, undefined, false, undefined]);
    expect(told).toHaveLength(1);
  });
});
