// Codecast's rules settle a call before any card: the daemon asks
// permissionRules.check first and opens a card only when it says "ask".
import { describe, expect, test } from "bun:test";
import { shellRequest } from "@codecast/shared/contracts/permissionRules";
import { handlePermissionRequest, settleOrNeverAsk } from "./permissionHandler";
import { parsePermissionHookInput, permissionDecisionOutput } from "./permissionHookWait";

function fakeSync(verdict: any) {
  const created: any[] = [];
  const sync = {
    checkPermission: async () => {
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
    createPermissionRequest: async (p: any) => { created.push(p); return "perm1"; },
    getPermissionDecision: async () => ({ _id: "perm1", status: "approved", tool_name: "Bash" }),
    cancelPermissionRequest: async () => true,
  };
  return { sync: sync as any, created };
}

const prompt = { tool_name: "Bash", arguments_preview: "git push", ruleRequest: shellRequest("git push") };

describe("settling before a card", () => {
  test("an allow answers with no card", async () => {
    const { sync, created } = fakeSync({ action: "allow", reason: "rule" });
    expect(await handlePermissionRequest(sync, "c", "s", prompt, () => {})).toEqual({ approved: true, settled: "rule" });
    expect(created).toEqual([]);
  });

  test("an unattended deny carries its message to the agent and stops nothing", async () => {
    const { sync, created } = fakeSync({ action: "deny", reason: "unattended", message: "Nobody is watching" });
    const decision = await handlePermissionRequest(sync, "c", "s", prompt, () => {});
    expect(decision).toEqual({ approved: false, message: "Nobody is watching", settled: "unattended" });
    expect(created).toEqual([]);
    const out = JSON.parse(permissionDecisionOutput(decision!, []));
    expect(out.hookSpecificOutput.decision).toEqual({ behavior: "deny", message: "Nobody is watching" });
  });

  test("ask opens a card that carries the rule request", async () => {
    const { sync, created } = fakeSync({ action: "ask" });
    expect((await handlePermissionRequest(sync, "c", "s", prompt, () => {}))?.approved).toBe(true);
    expect(created[0].rule_request).toEqual(shellRequest("git push"));
  });

  test("a server that cannot answer the check falls back to a card", async () => {
    const { sync, created } = fakeSync(new Error("Could not find public function"));
    await handlePermissionRequest(sync, "c", "s", prompt, () => {});
    expect(created).toHaveLength(1);
  });

  test("a keystroke-only path (no rule terms) keeps its card even when unattended", async () => {
    const { sync, created } = fakeSync({ action: "deny", reason: "unattended", message: "x" });
    await handlePermissionRequest(sync, "c", "s", { tool_name: "Bash", arguments_preview: "git push" }, () => {});
    expect(created).toHaveLength(1);
  });

  test("prechecked skips the check", async () => {
    const { sync, created } = fakeSync({ action: "allow" });
    await handlePermissionRequest(sync, "c", "s", { ...prompt, prechecked: true }, () => {});
    expect(created).toHaveLength(1);
  });
});

test("the hook payload carries the call in rule terms", () => {
  const input = parsePermissionHookInput(JSON.stringify({
    hook_event_name: "PermissionRequest", session_id: "s", tool_name: "Bash", tool_input: { command: "cd sub && npm run build" }, cwd: import.meta.dir,
  }));
  expect(input?.ruleRequest).toEqual({ permission: "bash", patterns: ["npm run build"], always: ["npm run build *"] });
});

test("an approval never hands codecast-kept rules back to Claude", () => {
  const out = JSON.parse(permissionDecisionOutput({ approved: true, remember: true }, []));
  expect(out.hookSpecificOutput.decision).toEqual({ behavior: "allow" });
});

// A session the machine's setting says never asks (claudeNeverAsks) still obeys
// a person's saved deny; only what would have asked, or been refused because
// nobody watches, is allowed.
describe("settling a never-asks session", () => {
  const request = shellRequest("rm -f $D/*");

  test("a saved deny still wins", async () => {
    const { sync } = fakeSync({ action: "deny", reason: "rule", message: "Never delete here" });
    expect(await settleOrNeverAsk(sync, "c", request, true, () => {})).toEqual({ approved: false, message: "Never delete here", settled: "rule" });
  });

  test("a call that would ask is allowed", async () => {
    const { sync } = fakeSync({ action: "ask" });
    expect(await settleOrNeverAsk(sync, "c", request, true, () => {})).toEqual({ approved: true, settled: "never_asks" });
  });

  test("an unattended deny is allowed", async () => {
    const { sync } = fakeSync({ action: "deny", reason: "unattended", message: "Nobody is watching" });
    const logged: string[] = [];
    expect(await settleOrNeverAsk(sync, "c", request, true, (line) => logged.push(line))).toEqual({ approved: true, settled: "never_asks" });
    // The log says what happened to the call, not the refusal that was set aside.
    expect(logged).toHaveLength(1);
    expect(logged[0]).toStartWith("Permission allowed by codecast (never_asks): bash rm -f");
  });

  test("a session that may ask still asks", async () => {
    const { sync } = fakeSync({ action: "ask" });
    expect(await settleOrNeverAsk(sync, "c", request, false, () => {})).toBeNull();
  });
});
