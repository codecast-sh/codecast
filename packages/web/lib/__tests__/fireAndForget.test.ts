// The composer's Ship it switch and the start it makes (lib/fireAndForget):
// the switch lives on the un-created stub, the start is the composer's own
// create with every pick the stub holds (createOptionsFromStub), a fresh
// session born hidden, and a refused start reopens a composer on the same words.
// Run: bun test lib/__tests__/fireAndForget.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { startFireAndForgetFrom } from "../fireAndForget";

const STUB = "stubfaf1";
// The real create paints the session's own row before it answers, which is where the Temporary intent is stamped.
const paintStub = (id: string) => useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [id]: { ...s.sessions[id], _id: id, session_id: id } } }) as any);
const real = { createSession: useInboxStore.getState().createSession, markTemporary: useInboxStore.getState().markTemporary, openCompose: useInboxStore.getState().openCompose };

function stub(fields: Record<string, unknown> = {}) {
  useInboxStore.getState().syncRecord("sessions", STUB, {
    _id: STUB, agent_type: "claude_code", project_path: "/Users/riley/src/app", git_root: "/Users/riley/src/app",
    model: "claude-opus-5-5", effort: "high", ...fields,
  });
}

afterEach(() => useInboxStore.setState(real as any));

describe("Ship it", () => {
  test("the switch flips on the stub and off again", () => {
    stub();
    useInboxStore.getState().setStubFireAndForget(STUB, true);
    expect(useInboxStore.getState().sessions[STUB]?._fireAndForget).toBe(true);
    useInboxStore.getState().setStubFireAndForget(STUB, false);
    expect(useInboxStore.getState().sessions[STUB]?._fireAndForget).toBeUndefined();
  });

  test("the start is the composer's create with the stub's picks, who sees it included, as a fresh session", async () => {
    stub({ _visibility: "private", _start: { priority: "pri-7" }, _linkedObject: { type: "task", id: "task_1" } });
    const calls: any[] = [];
    useInboxStore.setState({ createSession: async (opts: any) => { calls.push(opts); return "conv_1"; } } as any);
    await startFireAndForgetFrom(STUB, "Make the badge count stashed sessions", [{ storageId: "st_1", previewUrl: "blob:1", mime: "image/png", uploading: false }]);
    expect(calls).toHaveLength(1);
    const opts = calls[0];
    expect(opts).toMatchObject({
      agent_type: "claude_code",
      project_path: "/Users/riley/src/app",
      model: "opus",
      effort: "high",
      private: true,
      priority: "pri-7",
      linked_object: { type: "task", id: "task_1" },
      fire_and_forget: true,
      first_message: "Make the badge count stashed sessions",
      first_message_images: ["st_1"],
    });
    expect(opts.session_id).not.toBe(STUB);
  });

  test("a Temporary switch left on the stub is honored: the create is private and the new session is marked once it has an id", async () => {
    stub({ _temporary: true, _visibility: "summary", _team: "team" });
    const calls: any[] = [];
    const marked: string[] = [];
    const created = "k17shippedtemporaryconversation0";
    useInboxStore.setState({ createSession: async (opts: any) => { calls.push(opts); paintStub(opts.session_id); return created; }, markTemporary: async (id: string) => { marked.push(id); } } as any);
    await startFireAndForgetFrom(STUB, "tidy the imports");
    await new Promise((r) => setTimeout(r, 0));
    expect(calls[0]).toMatchObject({ private: true, fire_and_forget: true });
    expect(calls[0].team).toBeUndefined();
    expect(calls[0].team_visibility).toBeUndefined();
    expect(marked).toEqual([created]);
  });

  test("the store paints the new row out of every list from the first frame", async () => {
    stub();
    const store = useInboxStore.getState();
    const id = "fafrow1";
    void store.createSession({ agent_type: "claude_code", project_path: "/Users/riley/src/app", session_id: id, fire_and_forget: true, first_message: "x" }).catch(() => {});
    const row: any = useInboxStore.getState().sessions[id];
    expect(row.fire_and_forget).toBe(true);
    expect(row.inbox_stash_hidden).toBe(true);
    expect(row.inbox_closed_at).toBe(row.inbox_stashed_at);
  });

  test("a refused start reopens a composer on the same words", async () => {
    stub();
    const reopened: any[] = [];
    useInboxStore.setState({
      createSession: async () => { throw new Error("Pick the project the change goes into"); },
      openCompose: (q: string, ctx: any) => { reopened.push([q, ctx]); },
    } as any);
    await startFireAndForgetFrom(STUB, "fix the typo");
    expect(reopened).toEqual([["fix the typo", { projectPath: "/Users/riley/src/app", gitRoot: "/Users/riley/src/app", agentType: "claude_code" }]]);
  });

  test("a machine that lacks the agent starts nothing and reopens the composer on it", async () => {
    stub({ agent_type: "antigravity", target_device_id: "mini" });
    const calls: any[] = [];
    const reopened: any[] = [];
    useInboxStore.setState({
      machineRoster: [{ device_id: "mini", label: "Mac Mini", platform: "darwin", agent_clis: ["claude"] }],
      createSession: async (opts: any) => { calls.push(opts); return "conv_1"; },
      openCompose: (q: string, ctx: any) => { reopened.push([q, ctx]); },
    } as any);
    expect(await startFireAndForgetFrom(STUB, "fix the typo")).toBeNull();
    expect(calls).toEqual([]);
    expect(reopened).toEqual([["fix the typo", { projectPath: "/Users/riley/src/app", gitRoot: "/Users/riley/src/app", agentType: "antigravity", deviceId: "mini" }]]);
    useInboxStore.setState({ machineRoster: [] } as any);
  });

  test("from the desktop's popup window, a refused start opens the main window's composer on the same words", async () => {
    stub();
    const navigated: string[] = [];
    const g = globalThis as any;
    const hadWindow = "window" in g;
    const prev = g.window;
    g.window = { location: { pathname: "/palette" }, __CODECAST_ELECTRON__: { paletteNavigate: (p: string) => navigated.push(p) } };
    try {
      useInboxStore.setState({ createSession: async () => { throw new Error("Pick the project the change goes into"); } } as any);
      await startFireAndForgetFrom(STUB, "fix the typo");
    } finally {
      if (hadWindow) g.window = prev;
      else delete g.window;
    }
    expect(navigated).toHaveLength(1);
    const sp = new URLSearchParams(navigated[0].split("?")[1]);
    expect(navigated[0].startsWith("/inbox?")).toBe(true);
    expect(sp.get("compose")).toBe("fix the typo");
    expect(sp.get("project")).toBe("/Users/riley/src/app");
    expect(sp.get("agent")).toBe("claude_code");
  });
});
