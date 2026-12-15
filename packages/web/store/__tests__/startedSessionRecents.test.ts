import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { resolveRecentVisits } from "../../lib/recentVisits";

// A session you start joins recents the moment you start it, wherever it was
// started from, before the server has answered: the way back to it for a
// follow-up message.
const HERE = "a".repeat(32);
const STUB = "startedstubrecents1";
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

  test("under the place on screen while the create is in flight, then under its server id", async () => {
    const created = useInboxStore.getState().createSession({ agent_type: "claude_code", project_path: "/repo", session_id: STUB, first_message: "fix the flaky deploy check" });
    // Nothing awaited: the row is there before the server answers.
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([HERE, STUB]);
    expect(resolveRecentVisits(useInboxStore.getState(), 10).map((r) => r.title)).toEqual(["Where I am", "fix the flaky deploy check"]);

    landCreate(REAL);
    await created;
    useInboxStore.getState().resolveSessionId(STUB, REAL);
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([HERE, REAL]);
  });

  test("a blank you are on stays the place on screen when its create fires", () => {
    useInboxStore.setState({ recentVisits: [{ kind: "session", key: STUB, ts: 2 }, { kind: "session", key: HERE, ts: 1 }] } as any);
    void useInboxStore.getState().createSession({ agent_type: "claude_code", project_path: "/repo", session_id: STUB });
    expect(useInboxStore.getState().recentVisits.map((v) => v.key)).toEqual([STUB, HERE]);
  });
});
