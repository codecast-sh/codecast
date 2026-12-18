import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { OutboxEntry } from "@platform/engine";
import { useInboxStore } from "../inboxStore";
import { DispatchNotWiredError } from "../mutativeMiddleware";
import { commitProjectSwitch } from "../../lib/projectSwitch";
import { commitClaudeProfilePick } from "../../lib/claudeProfilePick";

// ct-112323: a project switch or profile pick whose reconfigureSession times out
// (so it waits in the outbox) and is then refused when the outbox replays it.
// The person must hear it once, the row must go back, and nothing the server
// accepted may hold the new path or profile, so a reload shows the old row too.

const ID = "jx700000000000000000000000replay";
const OLD = "/home/me/app";
const NEW = "/other/place";
const TIMEOUT = "Your request timed out. Try again later";
const REFUSAL = "Uncaught Error: Cannot reconfigure session with messages";

const store = () => useInboxStore.getState() as any;
const row = () => store().sessions[ID];

let outbox: Map<string, OutboxEntry>;
let reports: string[];
let accepted: Array<{ action: string; args: any; patches: any }>;
const realSetTimeout = globalThis.setTimeout;

function bind(convCommand: "timeout" | "refuse" | "hang") {
  const owner = {};
  store()._setDispatch(async (action: string, args: any, patches: any) => {
    if (action === "convCommand") {
      if (convCommand === "hang") return new Promise(() => {});
      throw new Error(convCommand === "timeout" ? TIMEOUT : REFUSAL);
    }
    accepted.push({ action, args, patches });
    return null;
  }, { owner });
  return owner;
}

/** What the server would hold for the row after every write it accepted. */
function serverHolds(field: string): unknown[] {
  const out: unknown[] = [];
  for (const w of accepted) {
    for (const rows of Object.values(w.patches ?? {}) as any[]) {
      const fields = rows?.[ID];
      if (fields && typeof fields === "object" && field in fields) out.push(fields[field]);
    }
  }
  return out;
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => realSetTimeout(r, 2));
  await new Promise((r) => realSetTimeout(r, 20));
}

beforeEach(() => {
  outbox = new Map();
  reports = [];
  accepted = [];
  // The retry ladder waits seconds between tries; the test runs it at once.
  (globalThis as any).setTimeout = (fn: any, ms?: number, ...rest: any[]) => realSetTimeout(fn, ms && ms >= 500 ? 0 : ms, ...rest);
  useInboxStore.setState({
    sessions: { [ID]: { _id: ID, session_id: ID, agent_type: "claude_code", message_count: 0, project_path: OLD, git_root: OLD, claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4", updated_at: 1 } as any },
    conversations: {},
    pending: {},
  } as any);
  store()._setDispatchError((_a: string, e: unknown) => { reports.push(String((e as Error)?.message ?? e)); });
  store()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
});

afterEach(() => {
  (globalThis as any).setTimeout = realSetTimeout;
  store()._clearRuntimeBindings();
});

const convCommandRows = () => [...outbox.values()].filter((e) => e.action === "convCommand");

describe("a reconfigure that times out and is refused on replay", () => {
  it("project switch: the path and the dropped profile come back, reported once, and the server never held them", async () => {
    bind("timeout");
    await commitProjectSwitch({
      id: ID, path: NEW, dropClaudeProfile: true,
      args: () => ({ claude_profile: null, model: "default", project_path: NEW, git_root: NEW, target_device_id: "laptop-2" }),
    });
    await until(() => convCommandRows().length === 1);
    expect(convCommandRows()).toHaveLength(1);
    expect(row().project_path).toBe(NEW);

    bind("refuse");
    await until(() => convCommandRows().length === 0);
    expect(convCommandRows()).toHaveLength(0);
    expect(reports.filter((m) => m.includes("Cannot reconfigure"))).toHaveLength(1);
    expect(row()).toMatchObject({ project_path: OLD, git_root: OLD, claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" });
    expect(serverHolds("project_path")).toEqual([]);
    expect(serverHolds("claude_profile")).toEqual([]);
  });

  it("profile pick: the previous profile comes back, reported once, and the server never held the new one", async () => {
    bind("timeout");
    await commitClaudeProfilePick({ conversationId: ID, next: { profile: "claude-two", model: "m2" }, notify: () => {} });
    await until(() => convCommandRows().length === 1);
    expect(row().claude_profile).toBe("claude-two");

    bind("refuse");
    await until(() => convCommandRows().length === 0);
    expect(reports.filter((m) => m.includes("Cannot reconfigure"))).toHaveLength(1);
    expect(row()).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" });
    expect(serverHolds("claude_profile")).toEqual([]);
  });

  it("a switch refused at once comes back the same way, reported once", async () => {
    bind("refuse");
    await commitProjectSwitch({
      id: ID, path: NEW, dropClaudeProfile: true,
      args: () => ({ claude_profile: null, model: "default", project_path: NEW, git_root: NEW }),
    });
    await until(() => reports.length > 0);
    expect(reports).toHaveLength(1);
    expect(row()).toMatchObject({ project_path: OLD, git_root: OLD, claude_profile: "claude-go", model: "glm-5.4" });
    expect(outbox.size).toBe(0);
  });

  const STUB = "stub-replay";
  function seedStub(creating: Promise<string>) {
    const base = store().sessions[ID];
    const stub = { ...base, _id: STUB, session_id: STUB, _launchSnapshot: { agent_type: "claude_code", project_path: OLD, git_root: OLD, model: "glm-5.4", claude_profile: "claude-go" } };
    useInboxStore.setState({ sessions: { [STUB]: stub }, pendingSessionCreates: { [STUB]: creating } } as any);
  }
  const switchStub = () => commitProjectSwitch({
    id: STUB, path: NEW, dropClaudeProfile: true,
    args: () => ({ claude_profile: null, model: "default", project_path: NEW, git_root: NEW }),
  });

  it("a stub whose create is in flight shows the pick at once, and the reconcile after the create takes it all back when refused on replay", async () => {
    let created!: (id: string) => void;
    seedStub(new Promise<string>((r) => { created = r; }));
    bind("timeout");
    const switching = switchStub();
    expect(store().sessions[STUB]).toMatchObject({ project_path: NEW });
    expect(store().sessions[STUB].claude_profile).toBeUndefined();
    store().resolveSessionId(STUB, ID);
    created(ID);
    await switching;
    await until(() => convCommandRows().length === 1);
    expect(convCommandRows()[0].args[2]).toMatchObject({ project_path: NEW, claude_profile: null });
    expect(row().project_path).toBe(NEW);

    bind("refuse");
    await until(() => convCommandRows().length === 0);
    expect(reports.filter((m) => m.includes("Cannot reconfigure"))).toHaveLength(1);
    expect(row()).toMatchObject({ project_path: OLD, git_root: OLD, claude_profile: "claude-go", model: "glm-5.4" });
    expect(serverHolds("project_path")).toEqual([]);
    expect(serverHolds("claude_profile")).toEqual([]);
  });

  it("a stub whose create parks keeps the pick, and the reconcile sends it once the create lands", async () => {
    seedStub(Promise.reject(new DispatchNotWiredError("createSession", true)));
    bind("hang");
    await switchStub();
    expect(store().sessions[STUB]).toMatchObject({ project_path: NEW });
    store().resolveSessionId(STUB, ID);
    await until(() => convCommandRows().length === 1);
    expect(convCommandRows()).toHaveLength(1);
    expect(convCommandRows()[0].args[2]).toMatchObject({ project_path: NEW, claude_profile: null });
    expect(row().project_path).toBe(NEW);
    expect(serverHolds("project_path")).toEqual([]);
  });

  it("an accepted switch paints at once and keeps the new path and profile", async () => {
    bind("hang");
    void commitProjectSwitch({
      id: ID, path: NEW, dropClaudeProfile: true,
      args: () => ({ claude_profile: null, model: "default", project_path: NEW, git_root: NEW }),
    });
    await new Promise((r) => realSetTimeout(r, 0));
    expect(row().project_path).toBe(NEW);
    expect(row().claude_profile).toBeUndefined();
  });
});
