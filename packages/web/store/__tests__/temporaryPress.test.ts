import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { __temporarySimSlots, holdDeleteWitness, learnRev, listRowOf, markPostCreate, markWhenCreated, releaseDeleteWitness, setTemporaryMarkFailureReporter } from "../temporarySlice";
import { makeDispatchBinding } from "../../lib/dispatchBinding";
import { temporaryErrorText } from "../../lib/temporaryErrors";
import { setFollowerTee } from "../syncReplication";
import { applyMutAsHost, recordingFollowerTee } from "./replicationTestKit";
import { tailSignature, type TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

// The press of a button travels with the write (convex lib/temporaryPress): made when it is pressed, returned from the action as its
// result, which the engine keeps unchanged in the outbox. And the Temporary intent a person turned off reaches the sync host too.
const ID = "k17temporaryconversationid000000";
const st = () => useInboxStore.getState();
const row = (over: Partial<TemporaryRow> = {}): TemporaryRow => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, ...over });
const tick = () => new Promise((r) => setTimeout(r, 0));
const later = async () => { for (let i = 0; i < 12; i++) await tick(); };
const owner = {};
/** A window just loaded: its learned revisions and held dialog witnesses are gone (its seq counter and id are the page's). */
const freshWindow = () => { const slots = __temporarySimSlots(); slots.set({ ...slots.fresh(), windowId: slots.get().windowId, lastSeq: slots.get().lastSeq }); };

type Sent = { action: string; args: any[]; result: any };

describe("the press travels with the write", () => {
  let sent: Sent[];
  beforeEach(() => {
    sent = [];
    freshWindow();
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, messages: {}, sessions: { [ID]: { _id: ID, title: "x" } }, conversations: { [ID]: { _id: ID } } } as any);
    st()._setDispatch(async (action: string, args: any[], _patches: any, result: any) => { sent.push({ action, args, result }); return null; }, { owner });
  });
  afterEach(() => st()._clearDispatch(owner));

  it("Make temporary, Keep and Delete now each send the window and a seq of their own, and no time", async () => {
    useInboxStore.setState({ temporarySessions: {} } as any);
    await st().markTemporary(ID);
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    await st().deleteTemporaryNow(ID);
    await st().keepTemporary(ID);
    expect(sent.map((s) => s.action)).toEqual(["markTemporary", "deleteTemporaryNow", "keepTemporary"]);
    const presses = sent.map((s) => s.result.press);
    for (const p of presses) {
      expect(typeof p.window).toBe("string");
      expect(Object.keys(p).filter((k) => /^(at|after|kept|revived|id)$/.test(k))).toEqual([]);
    }
    expect(new Set(presses.map((p) => p.window)).size).toBe(1);
    expect(presses[1].seq).toBe(presses[0].seq + 1);
    expect(presses[2].seq).toBe(presses[1].seq + 1);
  });

  it("each names the revision the window holds: the kept row's own, or the one an answer carried", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "kept", rev: 4 }) } } as any);
    await st().markTemporary(ID);
    expect(sent[0].result.press).toMatchObject({ rev: 4 });
    useInboxStore.setState({ temporarySessions: {} } as any);
    learnRev(ID, 9);
    learnRev(ID, 6);
    await st().markTemporary(ID);
    expect(sent[1].result.press).toMatchObject({ rev: 9 });
  });

  it("Keep names the revision the window held, read before the Keep takes the row out, so the window's next press can follow it", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 5 }) } } as any);
    await st().keepTemporary(ID);
    expect(sent[0].result.press).toMatchObject({ rev: 5 });
    // The row is gone from the store now: the next press names what the window learned, or nothing.
    useInboxStore.setState({ temporarySessions: {} } as any);
    await st().keepTemporary(ID);
    expect(sent[1].result.press.rev).toBeNull();
    learnRev(ID, 8);
    await st().keepTemporary(ID);
    expect(sent[2].result.press).toMatchObject({ rev: 8 });
  });

  it("a value the window does not hold is sent as none, never as a number that could pass for 'nothing changed'", async () => {
    const OTHER = "k17unknownconversationid000000";
    useInboxStore.setState({ temporarySessions: { [OTHER]: row({ _id: OTHER, conversation_id: OTHER }) }, sessions: {}, conversations: {} } as any);
    await st().deleteTemporaryNow(OTHER);
    expect(sent[0].result.press).toMatchObject({ rev: null, messages: null, transcript: null, tail: null });
    // A list row without a count holds none yet: 0, which the server reads as less than it has.
    useInboxStore.setState({ sessions: { [OTHER]: { _id: OTHER } } } as any);
    await st().deleteTemporaryNow(OTHER);
    expect(sent[1].result.press).toMatchObject({ messages: 0, transcript: 0, tail: tailSignature([]) });
  });

  it("Delete now names the count, the transcript revision and the newest message the window holds", async () => {
    useInboxStore.setState({
      sessions: { [ID]: { _id: ID, message_count: 9, transcript_revision: 2 } },
      messages: { [ID]: [{ _id: "m1", timestamp: 1, content: "abc" }, { _id: "m2", timestamp: 5, content: "hello", tool_calls: [{}] }, { _id: "mine", timestamp: 9, content: "unsent", _isOptimistic: true }] },
    } as any);
    await st().deleteTemporaryNow(ID);
    // The window holds two of the nine messages the session has, none older than the margin: it names no tail, which never matches.
    expect(sent[0].result.press).toMatchObject({ messages: 9, transcript: 2, tail: null });
    // Holding all of them, it names the tail of the two it holds as they are (the unsent one is not the server's).
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, sessions: { [ID]: { _id: ID, message_count: 2, transcript_revision: 2 } } } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[1].result.press).toMatchObject({ messages: 2, transcript: 2, tail: tailSignature([{ _id: "m1", timestamp: 1, content: "abc" }, { _id: "m2", timestamp: 5, content: "hello", tool_calls: [{}] }]) });
  });

  it("the open conversation's live count wins over a lagging sessions row, so a message the person saw is not told as new on every press", async () => {
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, message_count: 3 } }, conversations: { [ID]: { _id: ID, message_count: 5 } } } as any);
    expect(listRowOf(st() as any, ID)).toMatchObject({ message_count: 5 });
    await st().deleteTemporaryNow(ID);
    expect(sent[0].result.press).toMatchObject({ messages: 5 });
    // A count that fell (a message deleted, a banner superseded) is the live one: the sessions row has not caught up.
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, message_count: 7 } }, conversations: { [ID]: { _id: ID, message_count: 5 } } } as any);
    expect(listRowOf(st() as any, ID)).toMatchObject({ message_count: 5 });
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[1].result.press).toMatchObject({ messages: 5 });
    // No count on the conversation yet: the sessions row's.
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, message_count: 7, transcript_revision: 2 } }, conversations: { [ID]: { _id: ID } } } as any);
    expect(listRowOf(st() as any, ID)).toMatchObject({ message_count: 7, transcript_revision: 2 });
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, message_count: 5, transcript_revision: 1 } }, conversations: { [ID]: { _id: ID, message_count: 5, transcript_revision: 3 } } } as any);
    expect(listRowOf(st() as any, ID)).toMatchObject({ transcript_revision: 3 });
  });

  it("the dialog's witness is what the press names: a message that arrives behind the open dialog is not seen", async () => {
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, message_count: 1 } }, messages: { [ID]: [{ _id: "m1", timestamp: 1, content: "a" }] } } as any);
    holdDeleteWitness(st() as any, ID);
    useInboxStore.setState({ sessions: { [ID]: { _id: ID, message_count: 2 } }, messages: { [ID]: [{ _id: "m1", timestamp: 1, content: "a" }, { _id: "m2", timestamp: 2, content: "new" }] } } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[0].result.press).toMatchObject({ messages: 1, tail: tailSignature([{ _id: "m1", timestamp: 1, content: "a" }]) });
    // The witness is used once: the next press names what the window holds then.
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[1].result.press).toMatchObject({ messages: 2, tail: tailSignature([{ _id: "m1", timestamp: 1, content: "a" }, { _id: "m2", timestamp: 2, content: "new" }]) });
    // A dialog closed without a press lets go of its witness.
    holdDeleteWitness(st() as any, ID);
    releaseDeleteWitness(ID);
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, sessions: { [ID]: { _id: ID, message_count: 4 } } } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[2].result.press).toMatchObject({ messages: 4 });
  });

  // A press carries no time, so a device clock that is right, fast or slow makes the same press: only its seq differs.
  for (const [label, skew] of [["right", 0], ["10 s fast", 10_000], ["3 h fast", 3 * 3600_000], ["3 h slow", -3 * 3600_000]] as const) {
    it(`the press is the same on a clock that is ${label}`, async () => {
      const real = Date.now;
      Date.now = () => real() + skew;
      try {
        useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "kept", rev: 4 }) }, sessions: { [ID]: { _id: ID, message_count: 9 } } } as any);
        await st().markTemporary(ID);
        useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 5 }) } } as any);
        await st().deleteTemporaryNow(ID);
      } finally { Date.now = real; }
      const strip = (p: any) => { const { window: _w, seq: _s, ...rest } = p; return rest; };
      expect(sent.map((s) => strip(s.result.press))).toEqual([{ rev: 4 }, { rev: 5, messages: 9, transcript: 0, tail: null }]);
    });
  }

  it("a Delete now with nothing to expire still sends its press, so the server can tell a replay from a new press", async () => {
    useInboxStore.setState({ temporarySessions: {} } as any);
    await st().deleteTemporaryNow(ID);
    expect(sent[0].result.press.window).toBeTruthy();
    expect(sent[0].result.press.seq).toBeGreaterThan(0);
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

// Every press of a window takes the next seq, one counter per page load, so the server tells a replay (the same seq) from a press
// overtaken by a newer one of the window (a lower seq) without a clock (convex lib/temporaryPress).
describe("a window numbers its presses", () => {
  const A = "k17chainaconversationid00000000";
  const OTHER = "k17otherconversationid0000000000";
  let sent: Sent[];
  beforeEach(() => {
    sent = [];
    useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [A]: { _id: A }, [OTHER]: { _id: OTHER } }, conversations: { [A]: { _id: A }, [OTHER]: { _id: OTHER } } } as any);
    st()._setDispatch(async (action: string, args: any[], _p: any, result: any) => { sent.push({ action, args, result }); return null; }, { owner });
  });
  afterEach(() => st()._clearDispatch(owner));

  it("mark, Keep, mark: the seqs only rise, whatever the session", async () => {
    await st().markTemporary(A);
    await st().keepTemporary(A);
    await st().markTemporary(OTHER);
    await st().markTemporary(A);
    const seqs = sent.map((s) => s.result.press.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(4);
    expect(new Set(sent.map((s) => s.result.press.window)).size).toBe(1);
  });

  // Keep, then Make temporary, both while offline: the outbox sends them again with what it stored, the seqs unchanged.
  it("both pressed offline and drained together: the stored presses keep their seqs", async () => {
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
    expect(mark.result.press.seq).toBeGreaterThan(keep.result.press.seq);
    expect(keep.result.press).toEqual(first.find((d) => d.action === "keepTemporary")!.result.press);
    expect(mark.result.press).toEqual(first.find((d) => d.action === "markTemporary")!.result.press);
  });
});

describe("a Make temporary the server ignored", () => {
  let told: unknown[];
  beforeEach(() => {
    told = [];
    freshWindow();
    setTemporaryMarkFailureReporter((e) => told.push(temporaryErrorText(e)));
    useInboxStore.setState({ temporarySessions: {}, pending: {}, sessions: { [ID]: { _id: ID } }, conversations: { [ID]: { _id: ID } } } as any);
  });
  afterEach(() => { st()._clearDispatch(owner); setTemporaryMarkFailureReporter(() => {}); });
  const answers = (answer: unknown) => st()._setDispatch(makeDispatchBinding(async () => answer), { owner });

  it("kept since the person looked: the kept row takes the painted one's place, the person reads one line, and the next press names the revision the answer carried", async () => {
    answers({ phase: "permanent", ignored: true, reason: "kept", rev: 7 });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", rev: 7 });
    expect(told).toEqual(["it was kept since you looked"]);
    const sent: any[] = [];
    st()._setDispatch(async (_a: string, _args: any[], _p: any, result: any) => { sent.push(result); return { phase: "active" }; }, { owner });
    await st().markTemporary(ID);
    expect(sent[0].press.rev).toBe(7);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
  });

  it("the server holds the session in another phase: the painted row stays, whatever the reason", async () => {
    answers({ phase: "active", ignored: true, reason: "kept", rev: 7 });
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

// Keep takes the row out of the store, which leaves an exclude on it. The feed sends kept rows too, so the exclude never lifted and the
// window ignored every later state of the session: the laptop kept it, the phone made it temporary, and the laptop showed an ordinary
// session. The answer to the Keep drops the lock and stores the kept row.
describe("after a Keep, the window shows every later state of the session", () => {
  const feed = (rows: Array<Record<string, unknown>>) => st().syncTable("temporarySessions" as any, rows as any);
  const kept = (rev: number) => ({ _id: ID, conversation_id: ID, phase: "kept", rev });
  beforeEach(() => {
    freshWindow();
    useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 2 }) }, pending: {}, sessions: { [ID]: { _id: ID } }, conversations: { [ID]: { _id: ID } } } as any);
  });
  afterEach(() => { setFollowerTee(st(), null); st()._clearDispatch(owner); });

  it("Keep on the laptop, Make temporary on the phone, Delete now on the phone: each state shows", async () => {
    st()._setDispatch(makeDispatchBinding(async () => ({ phase: "permanent", rev: 3 })), { owner });
    await st().keepTemporary(ID);
    await later();
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", rev: 3 });
    expect((st().pending as any)[`temporarySessions:${ID}`]).toBeUndefined();
    feed([kept(3)]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept" });
    feed([row({ rev: 4 })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 4 });
    feed([row({ phase: "expired", rev: 5, expired_at: 9, delete_at: 99 })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "expired", rev: 5 });
  });

  it("the session's 301st kept row is not in the feed: the row goes with the push, and the next press still names the revision the Keep left", async () => {
    st()._setDispatch(makeDispatchBinding(async () => ({ phase: "permanent", rev: 7 })), { owner });
    await st().keepTemporary(ID);
    await later();
    feed([]);
    expect(st().temporarySessions[ID]).toBeUndefined();
    const sent: any[] = [];
    st()._setDispatch(async (_a: string, _args: any[], _p: any, result: any) => { sent.push(result); return { phase: "active", rev: 8 }; }, { owner });
    await st().markTemporary(ID);
    expect(sent[0].press.rev).toBe(7);
  });

  it("a Make temporary pressed behind the Keep, before its answer, keeps its painted row", async () => {
    let release!: (v: unknown) => void;
    st()._setDispatch(makeDispatchBinding(() => new Promise((r) => { release = r; })), { owner });
    const keep = st().keepTemporary(ID);
    useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 2 }) } } as any);
    release({ phase: "permanent", rev: 3 });
    await keep;
    await later();
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
  });

  it("two windows: the follower's Keep reaches the host with the kept row, and the host shows the phone's later states", async () => {
    const muts: any[] = [];
    st()._setDispatch(makeDispatchBinding(async () => ({ phase: "permanent", rev: 3 })), { owner });
    setFollowerTee(st(), recordingFollowerTee(muts));
    try { await st().keepTemporary(ID); await later(); } finally { setFollowerTee(st(), null); }
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept" });
    const heard = muts.filter((m) => m.type === "mut");
    // The host: it held the active row, hears the follower's writes, and then the server's feed brings the phone's state.
    useInboxStore.setState({ temporarySessions: { [ID]: row({ rev: 2 }) }, pending: {} } as any);
    for (const m of heard) applyMutAsHost(m.updates);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "kept", rev: 3 });
    expect((st().pending as any)[`temporarySessions:${ID}`]).toBeUndefined();
    feed([row({ rev: 4 })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active", rev: 4 });
    feed([row({ phase: "expired", rev: 5, expired_at: 9, delete_at: 99 })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "expired" });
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
