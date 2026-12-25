import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// Read new replies paints at once, rests on Read aloud, and goes back when the
// save is refused, like the Read aloud switch beside it.
const owner = {};
const me = () => useInboxStore.getState().currentUser as { read_aloud?: string; read_aloud_replies?: string } | null;
const refuse = async () => {
  throw new Error("[CONVEX M(dictation:setReadAloudReplies)] Uncaught Error: Turn on Read aloud first");
};

describe("setReadAloudReplies", () => {
  beforeEach(() => {
    useInboxStore.setState({ pending: {} } as any);
  });
  afterEach(() => {
    useInboxStore.getState()._clearDispatch(owner);
  });

  it("turning it on paints on and leaves Read aloud's own value alone", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1", read_aloud: "on" } } as any);
    useInboxStore.getState()._setDispatch(async () => null, { owner });
    const done = useInboxStore.getState().setReadAloudReplies(true);
    expect([me()!.read_aloud, me()!.read_aloud_replies]).toEqual(["on", "on"]);
    await done;
    expect([me()!.read_aloud, me()!.read_aloud_replies]).toEqual(["on", "on"]);
  });

  it("while Read aloud is off it stays off (the server refuses it too)", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    useInboxStore.getState()._setDispatch(async () => null, { owner });
    await useInboxStore.getState().setReadAloudReplies(true);
    expect(me()!.read_aloud_replies).toBeUndefined();
  });

  it("a refused save goes back to off", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1", read_aloud: "on" } } as any);
    useInboxStore.getState()._setDispatch(refuse, { owner });
    const done = useInboxStore.getState().setReadAloudReplies(true);
    expect(me()!.read_aloud_replies).toBe("on");
    await done.catch(() => {});
    expect(me()!.read_aloud_replies).toBeUndefined();
    expect(Object.keys((useInboxStore.getState() as any).pending ?? {})).toEqual([]);
  });

  it("turning Read aloud off paints both off, and a refused save brings both back", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1", read_aloud: "on", read_aloud_replies: "on" } } as any);
    useInboxStore.getState()._setDispatch(refuse, { owner });
    const done = useInboxStore.getState().setReadAloud(false);
    expect([me()!.read_aloud, me()!.read_aloud_replies]).toEqual([undefined, undefined]);
    await done.catch(() => {});
    expect([me()!.read_aloud, me()!.read_aloud_replies]).toEqual(["on", "on"]);
  });

  it("turning Read aloud on does not turn the new switch on", async () => {
    useInboxStore.setState({ currentUser: { _id: "u1" } } as any);
    useInboxStore.getState()._setDispatch(async () => null, { owner });
    await useInboxStore.getState().setReadAloud(true);
    expect(me()!.read_aloud_replies).toBeUndefined();
  });
});
