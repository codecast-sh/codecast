import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// currentUser is a localFirst singleton: a person's starred, hidden and ordered
// models paint now, hold over a stale push of the user row, dispatch one named
// write per change, and go back if the server refuses.
const ME = "u".repeat(32);

describe("setModelPreference", () => {
  const owner = {};
  let refuse = false;
  let calls: Array<{ action: string; args: any[] }> = [];
  beforeEach(() => {
    refuse = false;
    calls = [];
    useInboxStore.setState({ currentUser: { _id: ME, default_models: { claude: "opus" } } as any, pending: {} } as any);
    useInboxStore.getState()._setDispatch(async (action: string, args: any[]) => {
      calls.push({ action, args });
      if (refuse) throw new Error("Uncaught Error: no");
      return null;
    }, { owner });
  });
  afterEach(() => useInboxStore.getState()._clearDispatch(owner));

  const prefs = () => (useInboxStore.getState().currentUser as any).model_preferences;
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it("paints the preference now, keeps the other clients and the default pin, and dispatches it", () => {
    useInboxStore.getState().setModelPreference("claude", { starred: ["opus"] });
    useInboxStore.getState().setModelPreference("codex", { hidden: ["gpt-6-sol"] });
    expect(prefs()).toEqual({ claude: { starred: ["opus"] }, codex: { hidden: ["gpt-6-sol"] } });
    expect((useInboxStore.getState().currentUser as any).default_models).toEqual({ claude: "opus" });
    expect(calls.map((c) => [c.action, c.args])).toEqual([
      ["setModelPreference", ["claude", { starred: ["opus"] }]],
      ["setModelPreference", ["codex", { hidden: ["gpt-6-sol"] }]],
    ]);
  });

  it("holds over a stale push of the user row", () => {
    useInboxStore.getState().setModelPreference("claude", { hidden: ["haiku"] });
    useInboxStore.getState().syncTable("currentUser", { _id: ME, default_models: { claude: "opus" }, last_seen: 5 });
    expect(prefs().claude).toEqual({ hidden: ["haiku"] });
  });

  it("null clears a client's entry", () => {
    useInboxStore.getState().setModelPreference("claude", { hidden: ["haiku"] });
    useInboxStore.getState().setModelPreference("claude", null);
    expect(prefs()).toEqual({});
    expect(calls.at(-1)).toEqual({ action: "setModelPreference", args: ["claude", null] });
  });

  it("a refused write puts the old preference back", async () => {
    useInboxStore.getState().setModelPreference("claude", { starred: ["opus"] });
    await settle(() => !Object.keys(useInboxStore.getState().pending as any).some((k) => k.startsWith("currentUser")));
    refuse = true;
    useInboxStore.getState().setModelPreference("claude", { starred: ["opus", "sonnet"] });
    expect(prefs().claude.starred).toEqual(["opus", "sonnet"]);
    await settle(() => prefs().claude.starred.length === 1);
    expect(prefs().claude).toEqual({ starred: ["opus"] });
  });
});
