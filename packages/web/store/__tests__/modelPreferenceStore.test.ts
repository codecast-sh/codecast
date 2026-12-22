import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { outboxCoalesceKeyFor } from "../mutativeMiddleware";
import { makeDispatchBinding } from "../../lib/dispatchBinding";

// currentUser is a localFirst singleton: a person's starred, hidden and ordered
// models paint now, hold over a stale push of the user row, dispatch one named
// write per change, and go back if the server refuses.
const ME = "u".repeat(32);

describe("setModelPreference", () => {
  const owner = {};
  let refuse = false;
  let calls: Array<{ action: string; args: any[] }> = [];
  // While held, a dispatch waits: the server has answered nothing yet.
  let gate: Promise<void> | null = null;
  beforeEach(() => {
    refuse = false;
    gate = null;
    calls = [];
    useInboxStore.setState({ currentUser: { _id: ME, default_models: { claude: "opus" } } as any, pending: {} } as any);
    // The real binding: it settles the write's lock when the server acknowledges it.
    useInboxStore.getState()._setDispatch(makeDispatchBinding(async ({ action, args }) => {
      calls.push({ action, args });
      if (gate) await gate;
      if (refuse) throw new Error("Uncaught Error: no");
      return null;
    }), { owner });
  });
  afterEach(() => useInboxStore.getState()._clearDispatch(owner));

  const prefs = () => (useInboxStore.getState().currentUser as any).model_preferences;
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  const star = (key: string) => ({ op: "star", key }) as const;
  const idle = () => !Object.keys(useInboxStore.getState().pending as any).some((k) => k.startsWith("currentUser"));

  it("paints the operation now, keeps the other clients and the default pin, and dispatches the operation", () => {
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    useInboxStore.getState().setModelPreference("codex", { op: "hide", key: "gpt-6-sol" });
    expect(prefs()).toEqual({ claude: { starred: ["opus"] }, codex: { hidden: ["gpt-6-sol"] } });
    expect((useInboxStore.getState().currentUser as any).default_models).toEqual({ claude: "opus" });
    expect(calls.map((c) => [c.action, c.args])).toEqual([
      ["setModelPreference", ["claude", { op: "star", key: "opus" }]],
      ["setModelPreference", ["codex", { op: "hide", key: "gpt-6-sol" }]],
    ]);
  });

  it("holds over a stale push of the user row", () => {
    useInboxStore.getState().setModelPreference("claude", { op: "hide", key: "haiku" });
    useInboxStore.getState().syncTable("currentUser", { _id: ME, default_models: { claude: "opus" }, last_seen: 5 });
    expect(prefs().claude).toEqual({ hidden: ["haiku"] });
  });

  it("undoing the last operation clears a client's entry", () => {
    useInboxStore.getState().setModelPreference("claude", { op: "hide", key: "haiku" });
    useInboxStore.getState().setModelPreference("claude", { op: "show", key: "haiku" });
    expect(prefs()).toEqual({});
    expect(calls.at(-1)).toEqual({ action: "setModelPreference", args: ["claude", { op: "show", key: "haiku" }] });
  });

  it("two quick operations build on each other, and a repeat changes nothing", () => {
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    useInboxStore.getState().setModelPreference("claude", star("sonnet"));
    useInboxStore.getState().setModelPreference("claude", star("sonnet"));
    useInboxStore.getState().setModelPreference("claude", { op: "hide", key: "haiku" });
    expect(prefs().claude).toEqual({ starred: ["opus", "sonnet"], hidden: ["haiku"] });
  });

  const merged = { claude: { starred: ["opus"], hidden: ["haiku"], order: ["opus", "sonnet"] } };
  const push = (model_preferences: any) => useInboxStore.getState().syncTable("currentUser", { _id: ME, default_models: { claude: "opus" }, model_preferences });

  it("the merged row the server answers lands, whether its push comes before the acknowledgement or after", async () => {
    // Convex delivers the update a write produced before it resolves the write: the usual order.
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    // The server applied the star to a row another device had already hidden haiku on.
    push(merged);
    expect(prefs().claude).toEqual({ starred: ["opus"] });
    release();
    await settle(idle);
    expect(idle()).toBe(true);
    expect(prefs()).toEqual(merged);

    // The other order: the acknowledgement first, then the push.
    gate = null;
    useInboxStore.getState().setModelPreference("claude", star("fable"));
    await settle(() => (useInboxStore.getState().pending as any)["currentUser::model_preferences"]?.acked === true);
    const later = { claude: { starred: ["fable", "opus"], hidden: ["haiku"], order: ["opus", "sonnet"] } };
    push(later);
    expect(prefs()).toEqual(later);
    expect(idle()).toBe(true);
    // Nothing stays locked: a change made on another device comes through.
    push({ claude: { hidden: ["haiku"] } });
    expect(prefs()).toEqual({ claude: { hidden: ["haiku"] } });
  });

  it("a push that arrives while the write is unanswered does not undo a quick second operation", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    useInboxStore.getState().setModelPreference("claude", star("sonnet"));
    push({ claude: { starred: ["opus"], hidden: ["haiku"] } });
    expect(prefs().claude.starred).toEqual(["opus", "sonnet"]);
    release();
    await settle(idle);
    // Both operations reached the server, which answers with both and what the other device added.
    push({ claude: { starred: ["opus", "sonnet"], hidden: ["haiku"] } });
    expect(prefs().claude).toEqual({ starred: ["opus", "sonnet"], hidden: ["haiku"] });
    expect(idle()).toBe(true);
  });

  it("an operation a full list refuses leaves the row alone and the server's refusal still reaches the store", async () => {
    const full = Array.from({ length: 200 }, (_, i) => `m${i}`);
    useInboxStore.setState({ currentUser: { _id: ME, model_preferences: { claude: { starred: full } } } as any });
    refuse = true;
    useInboxStore.getState().setModelPreference("claude", star("extra"));
    expect(prefs().claude.starred).toEqual(full);
    expect(calls.at(-1)).toEqual({ action: "setModelPreference", args: ["claude", { op: "star", key: "extra" }] });
    await settle(idle);
    expect(prefs().claude.starred).toEqual(full);
  });

  it("the outbox never folds two operations into one", () => {
    expect(outboxCoalesceKeyFor("setModelPreference", ["claude", star("opus")])).toBeNull();
    expect(outboxCoalesceKeyFor("setModelPreference", ["claude", star("sonnet")])).toBeNull();
  });

  it("a refused operation puts the old preference back", async () => {
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    await settle(idle);
    refuse = true;
    useInboxStore.getState().setModelPreference("claude", star("sonnet"));
    expect(prefs().claude.starred).toEqual(["opus", "sonnet"]);
    await settle(() => prefs().claude.starred.length === 1);
    expect(prefs().claude).toEqual({ starred: ["opus"] });
  });
});
