import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { AGENT_MODEL_CONFIG, listedModels } from "@codecast/shared/contracts";
import { applyModelPreference, modelStepOp } from "@codecast/shared/contracts/modelPreferences";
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
  const acked = () => (useInboxStore.getState().pending as any)["currentUser::model_preferences"]?.acked === true;
  const push = (model_preferences: any) => useInboxStore.getState().syncTable("currentUser", { _id: ME, default_models: { claude: "opus" }, model_preferences });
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

  it("holds over a stale push of the user row, and the acknowledgement does not put the older value back", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    useInboxStore.getState().setModelPreference("claude", { op: "hide", key: "haiku" });
    push({});
    expect(prefs().claude).toEqual({ hidden: ["haiku"] });
    release();
    await settle(acked);
    expect(prefs().claude).toEqual({ hidden: ["haiku"] });
    push({ claude: { hidden: ["haiku"] } });
    expect(prefs().claude).toEqual({ hidden: ["haiku"] });
    expect(idle()).toBe(true);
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

  it("the merged row the server answers lands on the first push after the acknowledgement", async () => {
    // The store hears the acknowledgement before the push of the same write: the feed applies its rows a render later.
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    await settle(acked);
    expect(prefs().claude).toEqual({ starred: ["opus"] });
    // The server applied the star to a row another device had already hidden haiku on.
    push(merged);
    expect(prefs()).toEqual(merged);
    expect(idle()).toBe(true);
    // Nothing stays locked: a change made on another device comes through.
    push({ claude: { hidden: ["haiku"] } });
    expect(prefs()).toEqual({ claude: { hidden: ["haiku"] } });
  });

  it("a merged row that came before the acknowledgement lands with the next push", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    push(merged);
    expect(prefs().claude).toEqual({ starred: ["opus"] });
    release();
    await settle(acked);
    push(merged);
    expect(prefs()).toEqual(merged);
    expect(idle()).toBe(true);
  });

  it("a push that arrives while the write is unanswered does not undo a quick second operation, nor does its acknowledgement", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    useInboxStore.getState().setModelPreference("claude", star("opus"));
    useInboxStore.getState().setModelPreference("claude", star("sonnet"));
    push({ claude: { starred: ["opus"], hidden: ["haiku"] } });
    expect(prefs().claude.starred).toEqual(["opus", "sonnet"]);
    release();
    await settle(acked);
    expect(prefs().claude.starred).toEqual(["opus", "sonnet"]);
    // Both operations reached the server, which answers with both and what the other device added.
    push({ claude: { starred: ["opus", "sonnet"], hidden: ["haiku"] } });
    expect(prefs().claude).toEqual({ starred: ["opus", "sonnet"], hidden: ["haiku"] });
    expect(idle()).toBe(true);
  });

  it("Move down on the last starred row, through the store action, reads as it was asked (the review's steps)", () => {
    const list = () => applyModelPreference(listedModels(AGENT_MODEL_CONFIG.claude), prefs()?.claude).listed.map((m) => m.key).filter((k) => k !== "default");
    const step = (key: string, dir: 1 | -1) => {
      const op = modelStepOp(prefs()?.claude, list(), key, dir);
      expect(op).toBeDefined();
      useInboxStore.getState().setModelPreference("claude", op!);
    };
    step("opus", -1);
    useInboxStore.getState().setModelPreference("claude", star("sonnet"));
    useInboxStore.getState().setModelPreference("claude", star("haiku"));
    expect(list()).toEqual(["sonnet", "haiku", "opus", "fable"]);
    step("sonnet", 1);
    expect(list()).toEqual(["haiku", "sonnet", "opus", "fable"]);
    expect(modelStepOp(prefs().claude, list(), "sonnet", 1)).toBeUndefined();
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
    await settle(acked);
    push({ claude: { starred: ["opus"] } });
    refuse = true;
    useInboxStore.getState().setModelPreference("claude", star("sonnet"));
    expect(prefs().claude.starred).toEqual(["opus", "sonnet"]);
    await settle(() => prefs().claude.starred.length === 1);
    expect(prefs().claude).toEqual({ starred: ["opus"] });
  });
});
