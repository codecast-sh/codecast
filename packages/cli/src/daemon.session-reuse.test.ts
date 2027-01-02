import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { missingPaneAgent, isDeliveryVerdict, freshDeliveryStartVerdict, pickReusableConversationTmux, startedSessionGuard, STARTED_SESSION_BOOT_WINDOW_MS } from "./daemon.js";
import { BLANK_START_HOLD_RECHECK_MS, BlankStartHoldError } from "./terminalHold.js";

// Regression coverage for the web new-session double-start (root-caused 2026-05-25).
//
// Root cause recap: one conversation spawned three Claude sessions (a killed
// conv-id-named session, an orphaned resume-fallback session, and the linked
// delivery-fresh session). startedSessionTmux is an in-memory cache that
// persists to disk and reloads on every daemon construction, so across the
// daemon's frequent restarts it can hold an entry pointing at a session killed
// in a prior lifetime. The delivery path acted on that stale entry, its cleanup
// deleted it (orphaning the live resume-fallback session whose discovery then
// aborted), and a redundant fresh session was spawned and became the winner.
//
// Fix: before spawning a fresh session, consult tmux — the durable source of
// truth — for a live session already tagged with this conversation, and reuse
// it. pickReusableConversationTmux is the pure selector at the heart of that.

describe("pickReusableConversationTmux", () => {
  const conv = "jx78tg3ttvyekf336x2kq402an87atbn";

  test("returns a live session tagged with the conversation", () => {
    expect(
      pickReusableConversationTmux(
        [{ tmuxSession: "cc-claude-oqssy1", conversationId: conv, alive: true }],
        conv,
      ),
    ).toBe("cc-claude-oqssy1");
  });

  test("ignores a dead session even if it matches the conversation (the killed q402 case)", () => {
    expect(
      pickReusableConversationTmux(
        [{ tmuxSession: "cc-claude-q402an87atbn", conversationId: conv, alive: false }],
        conv,
      ),
    ).toBeNull();
  });

  test("ignores live sessions for other conversations (no cwd-fallback hijack)", () => {
    expect(
      pickReusableConversationTmux(
        [{ tmuxSession: "cc-claude-other", conversationId: "someOtherConv", alive: true }],
        conv,
      ),
    ).toBeNull();
  });

  test("skips a dead match and reuses the live one for the same conversation", () => {
    expect(
      pickReusableConversationTmux(
        [
          { tmuxSession: "cc-claude-q402an87atbn", conversationId: conv, alive: false },
          { tmuxSession: "cc-claude-oqssy1", conversationId: conv, alive: true },
        ],
        conv,
      ),
    ).toBe("cc-claude-oqssy1");
  });

  test("ignores untagged sessions", () => {
    expect(
      pickReusableConversationTmux(
        [{ tmuxSession: "cc-claude-legacy", conversationId: null, alive: true }],
        conv,
      ),
    ).toBeNull();
  });

  test("returns null when there are no candidates", () => {
    expect(pickReusableConversationTmux([], conv)).toBeNull();
  });
});

// Source-invariant guards: the fix relies on two structural properties that are
// easy to silently regress. These assert against daemon.ts text (they do not
// execute the daemon).
const daemonSource = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts"),
  "utf8",
);

describe("double-start fix invariants", () => {
  test("normal resumes retain the conversation stamp across daemon restarts", () => {
    const start = daemonSource.indexOf("async function autoResumeSessionInner");
    const end = daemonSource.indexOf("logDelivery(`Auto-resumed", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(daemonSource.slice(start, end)).toContain('setTmuxSessionOption(tmuxSession, "@codecast_conversation_id", conversationId)');
  });

  test("startFreshSessionForDelivery consults tmux before spawning fresh", () => {
    const start = daemonSource.indexOf("async function startFreshSessionForDelivery");
    expect(start).toBeGreaterThan(-1);
    const body = daemonSource.slice(start, start + 6000);
    const reuseIdx = body.indexOf("findLiveTmuxForConversation");
    const spawnIdx = body.indexOf("launchBlankAgentPane(");
    expect(reuseIdx).toBeGreaterThan(-1);
    // The reuse lookup must precede the new-session spawn.
    expect(reuseIdx).toBeLessThan(spawnIdx);
  });

  test("the blank pane launcher tags its tmux, and both fallbacks use it", () => {
    // A blank pane must be tagged with its conversation so
    // findLiveTmuxForConversation can later see it (the orphaned-oqssy1 fix).
    const start = daemonSource.indexOf("async function launchBlankAgentPane");
    expect(start).toBeGreaterThan(-1);
    const body = daemonSource.slice(start, daemonSource.indexOf("\nasync function startFreshSessionForDelivery", start));
    expect(body).toContain('setTmuxSessionOption(tmuxSession, "@codecast_conversation_id", conversationId)');
    expect(body).toContain('setTmuxSessionOption(tmuxSession, "@codecast_agent_type", agentType)');
    expect(body).toContain("launchBinary(agentType");
    expect(body.indexOf("opts.beforeSpawn?.()")).toBeLessThan(body.indexOf('"new-session"'));
    const resume = daemonSource.indexOf("[REMOTE] Started fresh session ${tmuxSession} for conversation");
    expect(daemonSource.slice(resume - 1500, resume)).toContain("await launchBlankAgentPane({ conversationId, agentType: blankAgentType");
  });

  test("first-message startup rechecks app-server registration while waiting", () => {
    const start = daemonSource.indexOf("Waiting for start_session to register a session");
    expect(start).toBeGreaterThan(-1);
    const waitLoop = daemonSource.slice(start, start + 2500);
    // The recheck runs inside `deliveryStep`, which times the step; the await
    // moved to the wrapper, so the call is its last argument. The step is the
    // backend one: a cloud agent first, and the app-server when none owns it.
    expect(waitLoop).toMatch(/if \(await deliveryStep\([^)]*?,\s*tryBackendDelivery\)\) return true/);
    expect(waitLoop.indexOf("tryBackendDelivery")).toBeLessThan(
      waitLoop.indexOf("deliverViaFreshStart()"),
    );
    const backendStart = daemonSource.indexOf("const tryBackendDelivery = async");
    expect(backendStart).toBeGreaterThan(-1);
    expect(daemonSource.slice(backendStart, daemonSource.indexOf("\n  };", backendStart))).toMatch(/if \(!delivered\) \{[^}]*return tryAppServerDelivery\(\);/);
  });

  // A grok or gemini conversation whose first message found no session was held
  // for good: the fallback could only start Claude (ns795zd2, 470 holds over
  // three weeks to 2026-12-12). It now starts the conversation's own agent.
  test("the delivery fallback starts the declared agent, never another", () => {
    const start = daemonSource.indexOf("async function startFreshSessionForDelivery");
    expect(start).toBeGreaterThan(-1);
    const body = daemonSource.slice(start, start + 6000);
    const refusal = 'if (!declaredAgentType || declaredAgentType === "codex")';
    expect(body).toContain(refusal);
    expect(body).toContain("const agentType = declaredAgentType;");
    expect(body).toContain("conversationId, agentType, cwd: projectPath, config,");
    expect(body.indexOf(refusal)).toBeLessThan(body.indexOf("launchBlankAgentPane("));
    expect(body).not.toContain('"claude", ...safeBlankArgs');
  });

  test("a missing Grok holds delivery before repair and recovers when installed", async () => {
    const { resumeOrRepair } = await import("./resumeClaim.js");
    const dir = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "agent-path-"));
    try {
      let repairs = 0;
      const resume = () => resumeOrRepair("test-grok", async () => {
        const missing = missingPaneAgent("grok", dir);
        if (missing) throw missing;
        return true;
      }, async () => { repairs++; return false; });
      expect(isDeliveryVerdict(missingPaneAgent("grok", dir))).toBe(true);
      await expect(resume()).rejects.toThrow("grok is not installed");
      expect(repairs).toBe(0);
      fs.writeFileSync(path.join(dir, "grok"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect(await resume()).toBe("resumed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fresh delivery and resume check the executable before replacing a pane", () => {
    const fresh = daemonSource.slice(daemonSource.indexOf("async function startFreshSessionForDelivery"));
    const resume = daemonSource.slice(daemonSource.indexOf("async function autoResumeSessionInner"));
    expect(fresh.slice(0, fresh.indexOf("launchBlankAgentPane("))).toContain("missingPaneAgent(agentType)");
    expect(resume.slice(resume.lastIndexOf("await reuseLiveSession", resume.indexOf("await relocateForeignOccupant")), resume.indexOf("await relocateForeignOccupant"))).toContain("missingPaneAgent(agentType)");
  });

  // A Grok role start that failed left its launch prompt pending; every pass
  // refused the Claude fallback, returned false, and retried on the failure
  // ladder with no reason shown: 461 retries over 38h (2026-11-19).
  test("refusing an agent with no blank pane holds the message with its reason", () => {
    const start = daemonSource.indexOf("async function startFreshSessionForDelivery");
    const body = daemonSource.slice(start, start + 5000);
    const refusal = body.slice(body.indexOf('if (!declaredAgentType || declaredAgentType === "codex")'));
    expect(refusal.slice(0, refusal.indexOf("\n  }\n"))).toContain("throw new BlankStartHoldError(declaredAgentType)");
    const holdBranch = daemonSource.slice(daemonSource.indexOf("} else if (err instanceof CloudAgentHoldError"));
    expect(holdBranch.slice(0, holdBranch.indexOf("{"))).toContain("err instanceof BlankStartHoldError");
    const hold = new BlankStartHoldError("grok");
    expect(hold.holdReason).toContain("no grok session to resume");
    expect(hold.recheckMs).toBe(BLANK_START_HOLD_RECHECK_MS);
  });
});

// A transfer ("run on this device") queues resume_session for the destination.
// On 2026-09-19 two transfers did nothing: each conversation still had a start
// record from 18 hours earlier (the pane was started here while another device
// owned the conversation, so its first message was never delivered and the pane
// never linked). The resume guard treated any unlinked record as "freshly
// started" and returned early, so no pane was started and no delivery was
// scheduled until the human pressed kill and restart.
describe("startedSessionGuard", () => {
  const now = 1_789_826_355_000;

  test("skips the resume while an unlinked pane is still inside its boot window", () => {
    expect(startedSessionGuard({ startedAt: now - 5_000 }, false, now)).toBe("skip_booting");
    expect(startedSessionGuard({ startedAt: now - STARTED_SESSION_BOOT_WINDOW_MS + 1 }, false, now)).toBe("skip_booting");
  });

  test("replaces an unlinked start record that outlived its boot window", () => {
    expect(startedSessionGuard({ startedAt: now - STARTED_SESSION_BOOT_WINDOW_MS }, false, now)).toBe("replace_stale");
    expect(startedSessionGuard({ startedAt: now - 18 * 60 * 60 * 1000 }, false, now)).toBe("replace_stale");
  });

  test("proceeds when there is no record or the conversation is linked", () => {
    expect(startedSessionGuard(undefined, false, now)).toBe("proceed");
    expect(startedSessionGuard({ startedAt: now - 5_000 }, true, now)).toBe("proceed");
  });

  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, "daemon.ts"), "utf-8");

  test("resume_session tears a stale pane down instead of returning early", () => {
    const start = source.indexOf("// Fresh-session guard.");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, start + 3000);
    expect(body).toContain("startedSessionGuard(");
    expect(body).toContain('"replace_stale"');
    expect(body.indexOf('teardownConversationBackendsLive(conversationId, "continues")')).toBeGreaterThan(body.indexOf('"replace_stale"'));
  });

  test("the blank restart shares the boot window and reschedules delivery", () => {
    const anchor = source.indexOf("[REMOTE] Started fresh session ${tmuxSession} for conversation");
    const region = source.slice(anchor - 4700, anchor + 600);
    expect(region).not.toContain("60_000");
    expect(region).toContain('startedSessionGuard(existingStarted, false) === "skip_booting"');
    expect(region).toContain('clearConversationDeliveryAndResumeState(conversationId, undefined, "resume_session_blank")');
  });
});

// 2026-09-19: pulling a four minute old session to this machine logged "not
// found locally", rebuilt its transcript from the server over the real file,
// then failed with "Reconstituted file not found" while the file sat at that
// exact path. findSessionFile answers null on the first ask for a transcript
// younger than the index; the resume path treats null as absent.
describe("autoResumeSession transcript lookup", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, "daemon.ts"), "utf-8");
  const end = source.indexOf("Reconstituted file not found at expected path");
  const start = source.lastIndexOf("const forkFromSessionId = opts?.forkFromSessionId;", end);

  test("awaits ground truth before it decides the transcript is missing", () => {
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, end);
    expect(body).toContain("await awaitRecentSessionFile(forkFromSessionId ?? sessionId)");
    expect(body).toContain("await awaitRecentSessionFile(reconId)");
    expect(body).not.toMatch(/sessionFile = findSessionFile\(/);
  });
});

// An adopted pane keeps its real age. Both adoption sites stamped Date.now(),
// so each daemon restart made an old unlinked pane "freshly started" again and
// the resume guard skipped the very resume that would have replaced it.
describe("adopted panes keep their tmux creation time", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, "daemon.ts"), "utf-8");

  test("findLiveTmuxForConversation and warm restart read session_created", () => {
    const find = source.slice(source.indexOf("async function findLiveTmuxForConversation"));
    expect(find.slice(0, find.indexOf("async function recoverBlankCodexForDelivery"))).toContain("startedAt: await tmuxSessionCreatedAtMs(match)");
    const warm = source.slice(source.indexOf("const cachedSessionId = findCachedSessionIdForConversation(conversationCache, tmuxConvId);"));
    expect(warm.slice(0, 1200)).toContain("startedAt: await tmuxSessionCreatedAtMs(recoveredTmuxSession)");
  });
});

// A spawned station's brief was in flight while its start_session was still
// creating a worktree (2026-10-12). Delivery's wait ran out, it started a blank
// claude of its own, and that pane's link took the conversation's session
// binding: the real session synced into a new conversation and the workflow
// run read its hand as empty. A start_session owns the launch.
describe("freshDeliveryStartVerdict", () => {
  const conv = "jx7aq8wvcwppnq11b85c2e51h98g5953";
  const entry = { tmuxSession: "cc-claude-2e51h98g5953", projectPath: "/repo", startedAt: 1, agentType: "claude" as const };

  test("reuses the session a start already registered", async () => {
    let polled = 0;
    const verdict = await freshDeliveryStartVerdict(conv, { started: () => entry, startPending: () => false, pollCommands: async () => { polled++; } });
    expect(verdict).toEqual({ kind: "reuse", entry });
    expect(polled).toBe(0);
  });

  test("holds while this daemon is running the conversation's start", async () => {
    const verdict = await freshDeliveryStartVerdict(conv, { started: () => undefined, startPending: () => true, pollCommands: async () => {} });
    expect(verdict).toEqual({ kind: "held" });
  });

  test("a start still queued on the server runs before delivery decides, and its session is reused", async () => {
    let started: typeof entry | undefined;
    const verdict = await freshDeliveryStartVerdict(conv, { started: () => started, startPending: () => false, pollCommands: async () => { started = entry; } });
    expect(verdict).toEqual({ kind: "reuse", entry });
  });

  test("starts fresh only when no start exists anywhere, even if the queue cannot be read", async () => {
    const verdict = await freshDeliveryStartVerdict(conv, { started: () => undefined, startPending: () => false, pollCommands: async () => { throw new Error("offline"); } });
    expect(verdict).toEqual({ kind: "start" });
  });
});
