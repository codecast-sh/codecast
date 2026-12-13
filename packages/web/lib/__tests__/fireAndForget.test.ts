// The composer's Ship it switch and the start it makes (FireAndForget.tsx):
// the switch lives on the un-created stub, the start carries the launch the
// pickers show, and a refused start reopens a composer on the same words.
// Run: bun test lib/__tests__/fireAndForget.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { startFireAndForgetFrom } from "../fireAndForget";

const STUB = "stub-faf-1";
const real = { fireAndForget: useInboxStore.getState().fireAndForget, openCompose: useInboxStore.getState().openCompose };

function stub(fields: Record<string, unknown> = {}) {
  useInboxStore.getState().syncRecord("sessions", STUB, {
    _id: STUB, agent_type: "claude_code", project_path: "/Users/riley/src/app", git_root: "/Users/riley/src/app",
    model: "claude-opus-5-5", effort: "high", target_device_id: "dev-1", picked_device_id: "dev-1", ...fields,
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

  test("the start carries the request and the launch the pickers show", async () => {
    stub();
    const calls: any[] = [];
    useInboxStore.setState({ fireAndForget: async (start: any) => { calls.push(start); return { conversation_id: "c1", short_id: "jx7c1" }; } } as any);
    await startFireAndForgetFrom(STUB, "Make the badge count stashed sessions", [{ storageId: "st_1", previewUrl: "blob:1", mime: "image/png", uploading: false }]);
    expect(calls).toEqual([{
      prompt: "Make the badge count stashed sessions",
      agentType: "claude_code",
      projectPath: "/Users/riley/src/app",
      gitRoot: "/Users/riley/src/app",
      model: "opus",
      effort: "high",
      targetDeviceId: "dev-1",
      targetPicked: true,
      imageStorageIds: ["st_1"],
    }]);
  });

  test("a refused start reopens a composer on the same words", async () => {
    stub();
    const reopened: any[] = [];
    useInboxStore.setState({
      fireAndForget: async () => { throw new Error("Pick the project the change goes into"); },
      openCompose: (q: string, ctx: any) => { reopened.push([q, ctx]); },
    } as any);
    await startFireAndForgetFrom(STUB, "fix the typo");
    expect(reopened).toEqual([["fix the typo", { projectPath: "/Users/riley/src/app", gitRoot: "/Users/riley/src/app", agentType: "claude_code", deviceId: "dev-1" }]]);
  });
});
