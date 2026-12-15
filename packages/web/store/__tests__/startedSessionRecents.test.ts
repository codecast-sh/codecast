import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { resolveRecentVisits } from "../../lib/recentVisits";

// A session a person starts joins recents the moment they start it, wherever
// they started it from, before the server has answered: the way back to it
// for a follow-up message. A session started out of sight (a Scribe joining a
// huddle on its own) does not.
const HERE = "a".repeat(32);
const REAL = "f".repeat(32);

describe("a started session joins recents at once", () => {
  let landCreate!: (id: string) => void;
  beforeEach(() => {
    const store = useInboxStore.getState() as any;
    store._clearRuntimeBindings();
    useInboxStore.setState({
      sessions: { [HERE]: { _id: HERE, session_id: HERE, title: "Where I am", updated_at: 1, agent_type: "claude_code", message_count: 3 } },
      conversations: {}, pendingMessages: {}, pendingSessionCreates: {}, pending: {},
      currentConversation: {},
      recentVisits: [{ kind: "session", key: HERE, ts: 1 }],
    } as any);
    store._setDispatch((action: string) => action === "createSession"
      ? new Promise((r) => { landCreate = r; })
      : Promise.resolve(undefined));
  });

  afterEach(() => {
    (useInboxStore.getState() as any)._clearRuntimeBindings();
  });

  const start = (opts: { background?: boolean; deferCreate?: boolean } = {}) => {
    const store = useInboxStore.getState();
    return store.beginOptimisticSession({
      agentType: "claude_code", projectPath: "/repo", ...opts,
      create: (sid) => store.createSession({ agent_type: "claude_code", project_path: "/repo", session_id: sid, first_message: "fix the flaky deploy check" }),
    });
  };

  test("under the place on screen while the create is in flight, then under its server id", async () => {
    const { stubId, ready } = start();
    // Nothing awaited: the row is there before the server answers.
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([HERE, stubId]);
    expect(resolveRecentVisits(useInboxStore.getState(), 10).map((r) => r.title)).toEqual(["Where I am", "fix the flaky deploy check"]);

    landCreate(REAL);
    await ready;
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([HERE, REAL]);
  });

  test("a session started out of sight stays out of recents", () => {
    start({ background: true });
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([HERE]);
  });

  test("a blank you are on stays the place on screen when its create fires", () => {
    const { stubId, materialize } = start({ deferCreate: true });
    useInboxStore.setState({ recentVisits: [{ kind: "session", key: stubId, ts: 2 }, { kind: "session", key: HERE, ts: 1 }] } as any);
    void materialize();
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([stubId, HERE]);
  });
});
