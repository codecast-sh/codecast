// The composer's Ship it switch and the start it makes (lib/fireAndForget):
// the switch lives on the un-created stub, the start is the composer's own
// create with every pick the stub holds (createOptionsFromStub), a fresh
// session born hidden, and a refused start reopens a composer on the same words.
// Run: bun test lib/__tests__/fireAndForget.test.ts
import { afterEach, describe, expect, mock, test } from "bun:test";

const toasts: { kind: string; text: string }[] = [];
mock.module("sonner", () => {
  const push = (kind: string) => (text: unknown) => { toasts.push({ kind, text: String(text) }); return 1; };
  return {
    toast: Object.assign(push("default"), { error: push("error"), info: push("info"), success: push("success"), warning: push("warning"), dismiss: () => {}, loading: push("loading"), custom: push("custom"), promise: (p: any) => p }),
    Toaster: () => null,
  };
});

import { useInboxStore } from "../../store/inboxStore";
import { pendingImageUploads } from "../pendingUploads";
import { applyDispatchFailure } from "../dispatchBinding";
import { startFireAndForgetFrom } from "../fireAndForget";

const STUB = "stubfaf1";
const real = {
  createSession: useInboxStore.getState().createSession,
  openCompose: useInboxStore.getState().openCompose,
  currentConversation: useInboxStore.getState().currentConversation,
  machineRosterLive: useInboxStore.getState().machineRosterLive,
};
const RAW = "[CONVEX M(dispatch:run)] [Request ID: 8f2c1a] Server Error Uncaught Error: Pick the project the change goes into\n    at createFireAndForget (../../convex/spawn.ts:685:50)";
const errors = () => toasts.filter((t) => t.kind === "error");

function stub(fields: Record<string, unknown> = {}) {
  useInboxStore.getState().syncRecord("sessions", STUB, {
    _id: STUB, agent_type: "claude_code", project_path: "/Users/riley/src/app", git_root: "/Users/riley/src/app",
    model: "claude-opus-5-5", effort: "high", ...fields,
  });
}

afterEach(() => {
  useInboxStore.setState(real as any);
  pendingImageUploads.clear();
  toasts.length = 0;
});

/** A stub whose row holds no folder, so the chip draws the conversation on screen's (or nothing). */
function folderlessStub(onScreen: { projectPath?: string; gitRoot?: string } = {}) {
  useInboxStore.getState().syncRecord("sessions", STUB, { _id: STUB, agent_type: "claude_code", message_count: 0, project_path: undefined, git_root: undefined });
  useInboxStore.setState({ currentConversation: onScreen, machineRosterLive: false } as any);
}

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

  test("a stub with no folder starts in the folder the chip shows, once", async () => {
    folderlessStub({ projectPath: "/Users/riley/src/union-mobile", gitRoot: "/Users/riley/src/union-mobile" });
    const calls: any[] = [];
    useInboxStore.setState({ createSession: async (opts: any) => { calls.push(opts); return "conv_1"; } } as any);
    await startFireAndForgetFrom(STUB, "Move the picker");
    expect(calls).toHaveLength(1);
    expect(calls[0].project_path).toBe("/Users/riley/src/union-mobile");
    expect(errors()).toEqual([]);
  });

  test("with no folder anywhere it refuses before awaiting a picture upload, and sends nothing", async () => {
    folderlessStub();
    const calls: any[] = [];
    useInboxStore.setState({ createSession: async (opts: any) => { calls.push(opts); return "conv_1"; }, openCompose: () => {} } as any);
    pendingImageUploads.set("blob:never", new Promise<string | null>(() => {}));
    await startFireAndForgetFrom(STUB, "Move the picker", [{ previewUrl: "blob:never", mime: "image/png", uploading: true }]);
    expect(calls).toHaveLength(0);
    expect(errors()).toHaveLength(1);
    expect(errors()[0].text).toMatch(/pick the project/i);
  });

  test("a server refusal reads as one plain toast, with no server text", async () => {
    stub();
    useInboxStore.setState({ createSession: async () => { throw new Error(RAW); }, openCompose: () => {} } as any);
    await startFireAndForgetFrom(STUB, "fix the typo");
    expect(errors()).toHaveLength(1);
    expect(errors()[0].text).toBe("Could not start it: pick the project the change goes into");
    expect(errors()[0].text).not.toMatch(/Server Error|Uncaught|CONVEX|convex\/|spawn\.ts|Request ID|\bat\s/);
  });

  test("a refusal the dispatch failure toast already said adds no second toast", async () => {
    stub();
    const err = new Error(RAW);
    applyDispatchFailure("createSession", err, []);
    toasts.length = 0;
    useInboxStore.setState({ createSession: async () => { throw err; }, openCompose: () => {} } as any);
    await startFireAndForgetFrom(STUB, "fix the typo");
    expect(errors()).toHaveLength(0);
  });

  test("refuse, reopen, pick a folder, ship again: it starts in the picked folder", async () => {
    folderlessStub();
    const calls: any[] = [];
    const reopened: any[] = [];
    useInboxStore.setState({
      createSession: async (opts: any) => { calls.push(opts); return "conv_2"; },
      openCompose: (q: string, ctx: any) => { reopened.push([q, ctx]); },
    } as any);
    await startFireAndForgetFrom(STUB, "Move the picker");
    expect(reopened).toEqual([["Move the picker", { projectPath: undefined, gitRoot: undefined, agentType: "claude_code" }]]);
    // The reopened composer's picker stamps the folder on its stub, as the chip does.
    useInboxStore.getState().syncRecord("sessions", STUB, { _id: STUB, agent_type: "claude_code", project_path: "/Users/riley/src/app", git_root: "/Users/riley/src/app" });
    await startFireAndForgetFrom(STUB, reopened[0][0]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ project_path: "/Users/riley/src/app", first_message: "Move the picker" });
  });

  test("a refused start whose folder came from the chip reopens on that folder", async () => {
    folderlessStub({ projectPath: "/Users/riley/src/union-mobile" });
    const reopened: any[] = [];
    useInboxStore.setState({ createSession: async () => { throw new Error(RAW); }, openCompose: (q: string, ctx: any) => { reopened.push([q, ctx]); } } as any);
    await startFireAndForgetFrom(STUB, "Move the picker");
    expect(reopened[0][1]).toMatchObject({ projectPath: "/Users/riley/src/union-mobile", gitRoot: "/Users/riley/src/union-mobile" });
  });
});
