// The No memory switch on a new-session stub, and every way the stub becomes a session (docs/architecture/no-memory.md): the flag lives on
// the stub row as `no_memory` and rides createOptionsFromStub, so each create made from the stub carries it, and nothing about it changes
// who can see the session. A refused start reaches the person and keeps what they typed.
// Run: cd packages/web && bun test --isolate store/__tests__/noMemoryStub.test.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createOptionsFromStub, useInboxStore } from "../inboxStore";
import { startFireAndForgetFrom } from "../../lib/fireAndForget";
import { ghostRestartContextFor } from "../../hooks/useSessionRestart";
import { describeDispatchFailure } from "../../lib/dispatchFailureText";
import { noMemoryRefusal } from "@codecast/convex/convex/sessionLaunch";

const STUB = "stubnomem1";
const st = () => useInboxStore.getState() as any;
const real = { createSession: st().createSession };
const owner = {};

function stub(fields: Record<string, unknown> = {}) {
  st().syncRecord("sessions", STUB, { _id: STUB, session_id: STUB, agent_type: "claude_code", project_path: "/Users/riley/src/app", git_root: "/Users/riley/src/app", ...fields });
  st().syncRecord("conversations", STUB, { _id: STUB, agent_type: "claude_code" });
}
const capture = () => {
  const calls: any[] = [];
  useInboxStore.setState({ createSession: async (opts: any) => { calls.push(opts); return "k17createdconversation000000000"; } } as any);
  return calls;
};

beforeEach(() => {
  stub();
  // syncRecord merges, so a flag an earlier test left on the stub is taken off by hand.
  st().setStubNoMemory(STUB, false);
  st().setStubTemporary(STUB, false);
});
afterEach(() => { useInboxStore.setState(real as any); st()._clearDispatch(owner); });

describe("the switch on the stub", () => {
  test("a press writes the row's own no_memory on both rows, and pressing again takes it off", () => {
    st().setStubNoMemory(STUB, true);
    expect(st().sessions[STUB].no_memory).toBe(true);
    expect(st().conversations[STUB].no_memory).toBe(true);
    st().setStubNoMemory(STUB, false);
    expect(st().sessions[STUB].no_memory).toBeUndefined();
    expect(st().conversations[STUB].no_memory).toBeUndefined();
  });

  test("a created session has no switch: the write is refused for a server id", () => {
    const id = "k17serverconversationid000000000";
    st().syncRecord("sessions", id, { _id: id, session_id: "s", agent_type: "claude_code" });
    st().setStubNoMemory(id, true);
    expect(st().sessions[id].no_memory).toBeUndefined();
  });
});

describe("what createOptionsFromStub asks for", () => {
  test("no_memory only when the switch is on", () => {
    expect("no_memory" in createOptionsFromStub(st(), STUB)).toBe(false);
    st().setStubNoMemory(STUB, true);
    expect(createOptionsFromStub(st(), STUB).no_memory).toBe(true);
  });

  test("it changes nothing about who sees the session", () => {
    const without = createOptionsFromStub(st(), STUB);
    st().setStubNoMemory(STUB, true);
    const { no_memory: _on, ...rest } = createOptionsFromStub(st(), STUB) as any;
    expect(rest).toEqual(without);
  });

  test("with Temporary: both ride, either alone rides alone, and Temporary's own privacy does not leak into No memory", () => {
    st().setStubNoMemory(STUB, true);
    expect(createOptionsFromStub(st(), STUB)).toMatchObject({ no_memory: true });
    expect((createOptionsFromStub(st(), STUB) as any).private).toBeUndefined();
    st().setStubTemporary(STUB, true);
    expect(createOptionsFromStub(st(), STUB)).toMatchObject({ no_memory: true, private: true });
    st().setStubNoMemory(STUB, false);
    const temporaryOnly = createOptionsFromStub(st(), STUB) as any;
    expect(temporaryOnly.private).toBe(true);
    expect("no_memory" in temporaryOnly).toBe(false);
  });
});

describe("every way the stub becomes a session carries it", () => {
  test("the composer's send and the compose popup (createSessionFromStub)", async () => {
    const calls = capture();
    st().setStubNoMemory(STUB, true);
    await st().createSessionFromStub(STUB);
    expect(calls[0]).toMatchObject({ session_id: STUB, no_memory: true });
  });

  test("a retry or a heal after a failed or abandoned create (ensureSessionCreated)", async () => {
    const calls = capture();
    st().setStubNoMemory(STUB, true);
    await st().ensureSessionCreated(STUB).catch(() => {});
    expect(calls).toHaveLength(1);
    expect(calls[0].no_memory).toBe(true);
  });

  test("a folder or an agent changed before the start leaves the switch where it was", async () => {
    const calls = capture();
    st().setStubNoMemory(STUB, true);
    st().updateSessionProject(STUB, "/Users/riley/src/other");
    st().setConversationAgent(STUB, "codex");
    await st().createSessionFromStub(STUB);
    expect(calls[0]).toMatchObject({ agent_type: "codex", project_path: "/Users/riley/src/other", no_memory: true });
  });

  test("Ship it makes a fresh session with the stub's picks, this one included", async () => {
    const calls = capture();
    st().setStubNoMemory(STUB, true);
    await startFireAndForgetFrom(STUB, "tidy the imports");
    expect(calls[0]).toMatchObject({ fire_and_forget: true, no_memory: true });
    expect(calls[0].session_id).not.toBe(STUB);
  });

  test("a start queued offline holds it in the create's own arguments", async () => {
    const queued: any[] = [];
    st()._setDispatch(async (action: string, args: any[]) => { queued.push({ action, args }); return null; }, { owner });
    st().setStubNoMemory(STUB, true);
    void st().createSessionFromStub(STUB).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    const create = queued.find((q) => q.action === "createSession");
    expect(create?.args[0]).toMatchObject({ session_id: STUB, no_memory: true });
  });

  test("the hosted assistant has no such switch: a flag left on the stub is dropped, not sent", async () => {
    const calls = capture();
    st().setStubNoMemory(STUB, true);
    st().setConversationAgent(STUB, "codecast");
    await st().createSessionFromStub(STUB);
    expect("no_memory" in calls[0]).toBe(false);
    expect(st().sessions[STUB].no_memory).toBeUndefined();
  });

  // The flag is the first stub's own: a second stub the composer makes (the real action, as another new session) starts with it off, and
  // the first keeps it. A flag kept anywhere else (module state, a draft shared by every stub) shows on the second stub's options or rows.
  test("a second stub starts with the switch off, and only the first stub's rows hold the flag", () => {
    st().setStubNoMemory(STUB, true);
    const second = st().beginOptimisticSession({ agentType: "claude_code", projectPath: "/Users/riley/src/app", deferCreate: true, create: async () => "k17secondcreated00000000000000" });
    expect(second.stubId).not.toBe(STUB);
    expect("no_memory" in createOptionsFromStub(st(), second.stubId)).toBe(false);
    expect(st().sessions[second.stubId].no_memory).toBeUndefined();
    expect(st().conversations[second.stubId]?.no_memory).toBeUndefined();
    expect(createOptionsFromStub(st(), STUB).no_memory).toBe(true);
    const flagged = (rows: Record<string, any>) => Object.keys(rows).filter((k) => rows[k]?.no_memory === true);
    expect(flagged(st().sessions)).toEqual([STUB]);
    expect(flagged(st().conversations)).toEqual([STUB]);
    // Flipping the second stub's switch leaves the first alone.
    st().setStubNoMemory(second.stubId, true);
    st().setStubNoMemory(STUB, false);
    expect(flagged(st().sessions)).toEqual([second.stubId]);
  });
});

describe("the row after the create", () => {
  test("a stub shows the mark from its own row at once, and the server's row keeps it", () => {
    st().setStubNoMemory(STUB, true);
    const id = "k17createdconversation000000000";
    st().resolveSessionId(STUB, id);
    const row = st().sessions[id];
    expect(row?.no_memory).toBe(true);
    st().syncRecord("sessions", id, { _id: id, session_id: STUB, agent_type: "claude_code", no_memory: true });
    expect(st().sessions[id].no_memory).toBe(true);
  });

  test("a session restarted from a stale tab sends what the tab remembers, flag included", () => {
    const id = "k17flaggedrestartconversation000";
    st().syncRecord("sessions", id, { _id: id, session_id: "sess-1", agent_type: "claude_code", project_path: "/p", title: "Quiet", no_memory: true });
    expect(ghostRestartContextFor(id)).toEqual({ session_id: "sess-1", project_path: "/p", agent_type: "claude_code", title: "Quiet", no_memory: true });
    st().syncRecord("sessions", id, { _id: id, no_memory: undefined });
    const plain = "k17plainrestartconversation000000";
    st().syncRecord("sessions", plain, { _id: plain, session_id: "sess-2", agent_type: "claude_code" });
    expect("no_memory" in ghostRestartContextFor(plain)).toBe(false);
  });
});

describe("a machine that cannot start it", () => {
  const refusal = noMemoryRefusal({ device_id: "dev1", display_name: "Studio", settings: {} }, true)!;

  test("the server's own refusal is told in the failure toast, by the machine's name", () => {
    const text = describeDispatchFailure({ action: "createSession", args: [{}], message: `[CONVEX M(dispatch:run)] Uncaught Error: ${refusal}` });
    expect(text).toBe(`Create session didn't go through — ${refusal}`);
    expect(text).toContain("Studio cannot start a session without memory yet");
  });

  test("a refused create leaves the typed message on the stub, to send again", async () => {
    const told: string[] = [];
    st()._setDispatchError((_action: string, e: unknown) => { told.push(String((e as Error)?.message ?? e)); });
    st()._setDispatch(async (action: string) => { if (action === "createSession") throw new Error(`Uncaught Error: ${refusal}`); return null; }, { owner });
    st().setStubNoMemory(STUB, true);
    const clientId = st().addOptimisticMessage(STUB, "do the thing quietly");
    await st().createSessionFromStub(STUB).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    const kept = (st().pendingMessages[STUB] ?? []).filter((m: any) => (m._clientId ?? m._id) === clientId);
    expect(kept).toHaveLength(1);
    expect(kept[0].content).toBe("do the thing quietly");
    expect(told.filter((m) => m.includes("cannot start a session without memory"))).toHaveLength(1);
  });
});

// A commit makes an ephemeral session an ordinary one, so Ship it and Ephemeral never ride together: the later press wins.
test("Ship it and Ephemeral turn each other off, and leave Isolated alone", () => {
  useInboxStore.setState({ sessions: { [STUB]: { _id: STUB, agent_type: "claude_code" } } } as any);
  const row = () => useInboxStore.getState().sessions[STUB] as any;
  const st = useInboxStore.getState();
  st.setStubNoMemory(STUB, true);
  st.setStubTemporary(STUB, true);
  st.setStubFireAndForget(STUB, true);
  expect([row()._fireAndForget, !!row()._temporary, row().no_memory]).toEqual([true, false, true]);
  st.setStubTemporary(STUB, true);
  expect([!!row()._fireAndForget, row()._temporary, row().no_memory]).toEqual([false, true, true]);
});

test("Ship it after Ephemeral keeps the session private, whatever the team saw before, until the person shares it", () => {
  const sent = () => createOptionsFromStub(st(), STUB) as any;
  st().setStubFireAndForget(STUB, false);
  for (const share of [() => st().setStubVisibility(STUB, "full"), () => st().setStubTeam(STUB, "team")]) {
    share();
    expect(sent().private).toBeUndefined();
    st().setStubTemporary(STUB, true);
    expect(sent().private).toBe(true);
    st().setStubFireAndForget(STUB, true);
    expect(sent().private).toBe(true);
    expect(sent().team_visibility).toBeUndefined();
    expect(sent().team).toBeUndefined();
    st().setStubFireAndForget(STUB, false);
    expect(sent().private).toBe(true);
  }
  st().setStubVisibility(STUB, "full");
  expect(sent()).toMatchObject({ team_visibility: "full" });
  expect(sent().private).toBeUndefined();
  st().setStubFireAndForget(STUB, true);
  expect(sent().private).toBeUndefined();
});
