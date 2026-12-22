import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { markWhenCreated, setTemporaryMarkFailureReporter } from "../temporarySlice";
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

  it("Make temporary, Keep and Delete now each send the time of the press and an id of its own", async () => {
    useInboxStore.setState({ temporarySessions: {} } as any);
    const before = Date.now();
    await st().markTemporary(ID);
    useInboxStore.setState({ temporarySessions: { [ID]: row() } } as any);
    await st().deleteTemporaryNow(ID);
    await st().keepTemporary(ID);
    const after = Date.now();
    expect(sent.map((s) => s.action)).toEqual(["markTemporary", "deleteTemporaryNow", "keepTemporary"]);
    for (const s of sent) {
      expect(s.result.press.at).toBeGreaterThanOrEqual(before);
      expect(s.result.press.at).toBeLessThanOrEqual(after);
      expect(typeof s.result.press.id).toBe("string");
    }
    expect(new Set(sent.map((s) => s.result.press.id)).size).toBe(3);
  });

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

  it("for its time: the painted row goes and the person reads one line", async () => {
    answers({ phase: "permanent", ignored: true, reason: "time" });
    await st().markTemporary(ID);
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(told).toEqual(["it was kept a moment ago. Try again."]);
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
