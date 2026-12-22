import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { settledDeleteNow } from "../temporaryDelete";
import type { TemporaryRow } from "@codecast/shared/contracts/temporarySessions";

const ID = "k17temporaryconversationid000000";
const st = () => useInboxStore.getState();
const row = (over: Partial<TemporaryRow> = {}): TemporaryRow => ({ _id: ID, conversation_id: ID, phase: "active", created_at: 1000, ...over });
const sessionRow = (over: Record<string, unknown> = {}) => ({ _id: ID, session_id: ID, title: "One-off", agent_type: "claude_code", updated_at: 2000, ...over });
const pushSessions = (over: Record<string, unknown> = {}) => st().syncTable("sessions", [sessionRow(over)] as any);
const pushConversations = (over: Record<string, unknown> = {}) => st().syncTable("conversations", [{ _id: ID, ...over }] as any);
const pushTemporary = (rows: TemporaryRow[]) => st().syncTable("temporarySessions", rows as any);
const hiddenAt = () => ({ session: (st().sessions[ID] as any)?.temporary_expired_at ?? null, conversation: (st().conversations[ID] as any)?.temporary_expired_at ?? null });

describe("what a server push does after Delete now was answered", () => {
  const owner = {};
  let answer: () => unknown;
  beforeEach(() => {
    answer = () => ({ status: "expired" });
    useInboxStore.setState({ temporarySessions: { [ID]: row() }, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, currentSessionId: null } as any);
    st()._setDispatch(async () => answer(), { owner });
  });
  afterEach(() => st()._clearDispatch(owner));

  const pushAll = (temp: TemporaryRow[], over: Record<string, unknown> = {}) => { pushSessions(over); pushConversations(over); pushTemporary(temp); };

  it("busy: the session stays on its clock through the sessions and temporarySessions pushes that follow", async () => {
    answer = () => ({ status: "busy" });
    await expect(settledDeleteNow(st(), ID)).rejects.toThrow(/still running/);
    pushAll([row()]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(Object.keys(st().pending).filter((k) => k.includes(ID))).toEqual([]);
  });

  it("permanent: the notice stays and the session stays in the lists through the pushes that follow", async () => {
    answer = () => ({ status: "permanent", reason: "plan" });
    await settledDeleteNow(st(), ID);
    pushAll([row({ phase: "permanent", permanent_reason: "plan" })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
    expect(Object.keys(st().pending).filter((k) => k.includes(ID))).toEqual([]);
  });

  it("expired, then a new message revives it on the server: the pushes bring it back here", async () => {
    await settledDeleteNow(st(), ID);
    expect(hiddenAt().session).toBeGreaterThan(0);
    const at = Date.now() + 2500;
    pushAll([row({ phase: "expired", expired_at: at, delete_at: at + 86_400_000 })], { temporary_expired_at: at });
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
    pushAll([row()], { temporary_expired_at: null });
    expect(st().temporarySessions[ID].phase).toBe("active");
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
  });

  it("a push computed before the delete does not flash the session back while the answer is on its way", async () => {
    let release!: (v: unknown) => void;
    answer = () => new Promise((r) => { release = r; });
    const done = settledDeleteNow(st(), ID);
    await new Promise((r) => setTimeout(r, 0));
    pushAll([row()], { temporary_expired_at: null });
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt().session).toBeGreaterThan(0);
    release({ status: "expired" });
    await done;
    const at = Date.now() + 2500;
    pushAll([row({ phase: "expired", expired_at: at, delete_at: at + 86_400_000 })], { temporary_expired_at: at });
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
  });
});

// The same question for the other controls: after the server refused the write (or answered it), do the pushes that follow show what
// the server holds, and does no lock of the write outlive it?
describe("the other controls and the pushes after their answer", () => {
  const owner = {};
  let answer: (action: string) => unknown;
  const locks = () => Object.keys(st().pending).filter((k) => k.includes(ID) || k.startsWith("temporarySettings"));
  beforeEach(() => {
    answer = () => null;
    useInboxStore.setState({ temporarySessions: {}, temporarySettings: null, pending: {}, sessions: { [ID]: sessionRow() }, conversations: { [ID]: { _id: ID } }, currentSessionId: null } as any);
    st()._setDispatch(async (action: string) => answer(action), { owner });
  });
  afterEach(() => st()._clearDispatch(owner));
  const refuse = () => { answer = () => { throw new Error("Uncaught Error: refused"); }; };

  it("a refused mark leaves no row and no lock, and the server's row shows when it arrives", async () => {
    refuse();
    await expect(st().markTemporary(ID)).rejects.toThrow();
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(locks()).toEqual([]);
    pushTemporary([row()]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "active" });
  });

  it("an answered mark leaves no lock once the server's row arrives, and the row leaves with the feed when the session is kept elsewhere", async () => {
    await st().markTemporary(ID);
    pushTemporary([row({ created_at: Date.now() + 7 })]);
    expect(locks()).toEqual([]);
    pushTemporary([]);
    expect(st().temporarySessions[ID]).toBeUndefined();
  });

  it("a refused Keep brings the row and the hiding back, with no lock left to hold them against a push", async () => {
    const at = 5000;
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "expired", expired_at: at, delete_at: at + 86_400_000 }) }, sessions: { [ID]: sessionRow({ temporary_expired_at: at }) }, conversations: { [ID]: { _id: ID, temporary_expired_at: at } } } as any);
    refuse();
    await expect(st().keepTemporary(ID)).rejects.toThrow();
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "expired" });
    expect(hiddenAt()).toEqual({ session: at, conversation: at });
    expect(locks()).toEqual([]);
    pushSessions({ temporary_expired_at: null });
    pushConversations({ temporary_expired_at: null });
    pushTemporary([row()]);
    expect(st().temporarySessions[ID].phase).toBe("active");
    expect(hiddenAt()).toEqual({ session: null, conversation: null });
  });

  it("Keep answered leaves no lock that would hold the next expiry back", async () => {
    const at = 5000;
    useInboxStore.setState({ temporarySessions: { [ID]: row({ phase: "expired", expired_at: at, delete_at: at + 86_400_000 }) }, sessions: { [ID]: sessionRow({ temporary_expired_at: at }) }, conversations: { [ID]: { _id: ID, temporary_expired_at: at } } } as any);
    await st().keepTemporary(ID);
    pushSessions({});
    pushConversations({});
    pushTemporary([]);
    expect(locks()).toEqual([]);
    const later = Date.now() + 5000;
    pushAll2([row({ phase: "expired", expired_at: later, delete_at: later + 86_400_000 })], later);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    expect(hiddenAt()).toEqual({ session: later, conversation: later });
  });

  it("a refused dismiss brings the notice back, and a dismissed one can return when the session turns ordinary again", async () => {
    const notice = row({ phase: "permanent", permanent_reason: "task" });
    useInboxStore.setState({ temporarySessions: { [ID]: notice } } as any);
    refuse();
    await expect(st().dismissTemporaryNotice(ID)).rejects.toThrow();
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent" });
    expect(locks()).toEqual([]);
    answer = () => null;
    await st().dismissTemporaryNotice(ID);
    pushTemporary([]);
    expect(locks()).toEqual([]);
    pushTemporary([row({ phase: "permanent", permanent_reason: "plan" })]);
    expect(st().temporarySessions[ID]).toMatchObject({ phase: "permanent", permanent_reason: "plan" });
  });

  it("a refused idle limit shows the server's again, and an answered one yields to the limit another device sets later", async () => {
    useInboxStore.setState({ temporarySettings: { idle_ms: 3_600_000, default_idle_ms: 3_600_000 } } as any);
    refuse();
    await expect(st().setTemporaryIdle(4 * 3_600_000)).rejects.toThrow();
    expect(st().temporarySettings!.idle_ms).toBe(3_600_000);
    expect(locks()).toEqual([]);
    answer = () => null;
    await st().setTemporaryIdle(4 * 3_600_000);
    st().syncTable("temporarySettings", { idle_ms: 4 * 3_600_000, default_idle_ms: 3_600_000 } as any);
    st().syncTable("temporarySettings", { idle_ms: 24 * 3_600_000, default_idle_ms: 3_600_000 } as any);
    expect(st().temporarySettings!.idle_ms).toBe(24 * 3_600_000);
    expect(locks()).toEqual([]);
  });

  function pushAll2(temp: TemporaryRow[], at: number) { pushSessions({ temporary_expired_at: at }); pushConversations({ temporary_expired_at: at }); pushTemporary(temp); }
});
