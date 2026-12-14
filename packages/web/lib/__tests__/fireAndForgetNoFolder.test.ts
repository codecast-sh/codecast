// ct-111210: Ship it on a new-session stub that holds no folder of its own.
// The composer's project chip falls back to the conversation on screen
// (sessionControls ProjectSwitcher: currentPath ... || ctxPath), so the person
// sees a project, but nothing stamped it on the stub. Ship it then waited for
// the pictures to upload (11 s) and sent a folderless create, which the server
// refused with "Server Error Uncaught Error: Pick the project the change goes
// into", shown raw in a toast; the reopened composer had the same empty folder.
//
// What a person should meet instead:
// - the start goes into the folder the chip showed, and
// - with no folder anywhere, the refusal comes at once (not after the uploads),
//   in plain words, and no folderless start reaches the server.
// Run: bun test lib/__tests__/fireAndForgetNoFolder.test.ts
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
import { startFireAndForgetFrom } from "../fireAndForget";

const STUB = "stubfafnofolder1";
const SHOWN = "/Users/riley/src/union-mobile";
const real = {
  createSession: useInboxStore.getState().createSession,
  openCompose: useInboxStore.getState().openCompose,
  currentConversation: useInboxStore.getState().currentConversation,
  machineRosterLive: useInboxStore.getState().machineRosterLive,
};

afterEach(() => {
  useInboxStore.setState(real as any);
  pendingImageUploads.clear();
  toasts.length = 0;
});

/** A composer stub with no folder stamped, on a screen whose conversation is in SHOWN (what the chip draws). */
function folderlessStub(conversationOnScreen: { projectPath?: string; gitRoot?: string }) {
  useInboxStore.getState().syncRecord("sessions", STUB, { _id: STUB, agent_type: "claude_code", message_count: 0 });
  // Before the live roster lands, the chip shows the conversation's folder as is (pathOnMyMachines gate off).
  useInboxStore.setState({ currentConversation: conversationOnScreen, machineRosterLive: false } as any);
}

/** A picture still uploading: its storage id never arrives during the test. */
function uploadingPicture() {
  const previewUrl = "blob:faf-nofolder-1";
  pendingImageUploads.set(previewUrl, new Promise<string | null>(() => {}));
  return { previewUrl, mime: "image/png", uploading: true };
}

/** Run the start, giving it a short window; uploads that never finish must not hold the answer. */
async function startWithin(ms: number, images: any[] = []) {
  const calls: any[] = [];
  const reopened: any[] = [];
  useInboxStore.setState({
    createSession: async (opts: any) => {
      calls.push(opts);
      if (!opts.project_path && !opts.git_root) throw new Error("[CONVEX M(dispatch:run)] Server Error Uncaught Error: Pick the project the change goes into at createFireAndForget (../../convex/spawn.ts:685:50)");
      return "conv_ok";
    },
    openCompose: (q: string, ctx: any) => { reopened.push([q, ctx]); },
  } as any);
  await Promise.race([startFireAndForgetFrom(STUB, "Move the union picker under the header", images), new Promise((r) => setTimeout(r, ms))]);
  return { calls, reopened };
}

describe("Ship it with no folder on the stub (ct-111210)", () => {
  test("starts in the folder the composer's project chip showed", async () => {
    folderlessStub({ projectPath: SHOWN, gitRoot: SHOWN });
    const { calls } = await startWithin(200);
    expect(toasts.filter((t) => t.kind === "error")).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].project_path || calls[0].git_root).toBe(SHOWN);
  });

  test("with no folder anywhere, it refuses at once in plain words, before the pictures finish uploading", async () => {
    folderlessStub({});
    const { calls } = await startWithin(200, [uploadingPicture()]);
    // No folderless create reaches the server.
    expect(calls.filter((c) => !c.project_path && !c.git_root)).toEqual([]);
    // The person hears now, not after the upload.
    const errors = toasts.filter((t) => t.kind === "error");
    expect(errors).toHaveLength(1);
    // In words a person reads, not the server's.
    expect(errors[0].text).not.toMatch(/Server Error|Uncaught|CONVEX|spawn\.ts/);
  });
});
