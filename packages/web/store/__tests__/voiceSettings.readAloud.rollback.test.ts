import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// The Read aloud switch paints at once and goes back when the save is refused,
// the way every other store write does (the engine rolls a refused action's
// field locks back): nothing here keeps a pending state of its own.
const owner = {};
const flag = () => (useInboxStore.getState().currentUser as { read_aloud?: string } | null)?.read_aloud;
const refuse = async () => {
  throw new Error("[CONVEX M(dictation:setReadAloud)] Uncaught Error: Read aloud is not available");
};

describe("setReadAloud when the save is refused", () => {
  beforeEach(() => {
    useInboxStore.setState({ pending: {} } as any);
  });
  afterEach(() => {
    useInboxStore.getState()._clearDispatch(owner);
  });

  it("turning it on paints on, then goes back to off", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    useInboxStore.getState()._setDispatch(refuse, { owner });
    const done = useInboxStore.getState().setReadAloud(true);
    expect(flag()).toBe("on");
    await done.catch(() => {});
    expect(flag()).toBeUndefined();
    expect(Object.keys((useInboxStore.getState() as any).pending ?? {})).toEqual([]);
  });

  it("turning it off paints off, then goes back to on", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1", read_aloud: "on" } } as any);
    useInboxStore.getState()._setDispatch(refuse, { owner });
    const done = useInboxStore.getState().setReadAloud(false);
    expect(flag()).toBeUndefined();
    await done.catch(() => {});
    expect(flag()).toBe("on");
    expect(Object.keys((useInboxStore.getState() as any).pending ?? {})).toEqual([]);
  });

  it("a save that goes through keeps what was painted", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    useInboxStore.getState()._setDispatch(async () => null, { owner });
    await useInboxStore.getState().setReadAloud(true);
    expect(flag()).toBe("on");
  });
});
