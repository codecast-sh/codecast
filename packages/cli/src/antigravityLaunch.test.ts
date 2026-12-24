import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AGENT_CLIENTS } from "@codecast/shared/contracts";
import { buildLaunchArgs, buildPrintArgs, getDefaultParamFlags, getPermissionFlags, permissionFlagsForMode } from "./launchCommand.js";
import { buildNonClaudeResumeCommand, isValidResumeSessionId, resolveResumeAgentType } from "./resumeCommand.js";
import { argvSessionId, isResumeInvocation } from "./sessionProcessMatcher.js";
import { classifyGlyphlessClientPaneState, classifyLivePaneFor, isAntigravityTrustDialog, paneReconcileObservation, usesPaneStatusReconcile } from "./tmuxPaneState.js";
import { buildBlankLaunchArgs, classifyStartedPane, classifyTranscriptTailFor, planTrustPromptStep, sessionProcessGrepToken } from "./daemon.js";
import type { Config } from "./config/types.js";

// Pane frames captured from agy 1.5.14 in tmux (120x40), account and paths
// scrubbed: the first-launch trust dialog, the idle composer after it, the same
// pane while a shell command ran, and after the turn answered.
const pane = (name: string) => fs.readFileSync(path.join(import.meta.dir, "__fixtures__", "antigravity", `pane-${name}.txt`), "utf8");
const agy = AGENT_CLIENTS.antigravity;
const id = "42733a6f-f5ef-48ca-9f08-d571bd62efdd";

describe("launch", () => {
  test("a managed pane auto-approves tool requests unless agent_args pins a mode", () => {
    expect(getPermissionFlags("antigravity", null)).toBe("--dangerously-skip-permissions");
    expect(getPermissionFlags("antigravity", { agent_args: { antigravity: "--mode plan" } } as Config)).toBeNull();
    expect(getPermissionFlags("antigravity", { agent_args: { antigravity: "--dangerously-skip-permissions" } } as Config)).toBeNull();
    expect(getPermissionFlags("antigravity", { agent_permission_modes: { antigravity: "default" } } as Config)).toBeNull();
    expect(getPermissionFlags("antigravity", { agent_permission_modes: { antigravity: "bypass" } } as Config)).toBe("--dangerously-skip-permissions");
  });

  test("cast exec's permission modes map onto agy's own", () => {
    expect(permissionFlagsForMode("antigravity", "bypass", "")).toBe("--dangerously-skip-permissions");
    expect(permissionFlagsForMode("antigravity", "plan", "")).toBe("--mode plan");
    expect(permissionFlagsForMode("antigravity", "default", "")).toBeNull();
    expect(permissionFlagsForMode("antigravity", "acceptEdits", "")).toBeNull();
    expect(permissionFlagsForMode("antigravity", "plan", "--mode auto")).toBeNull();
  });

  test("model and effort ride --model <base> --effort <level>, after configured args", () => {
    const { binaryArgs } = buildLaunchArgs({
      agentType: "antigravity",
      configuredArgs: "--add-dir /extra",
      permFlags: getPermissionFlags("antigravity", null),
      defaultFlags: null,
      modelAlias: "gemini-4-neon",
      requestedEffort: "low",
    });
    expect(binaryArgs).toEqual(["--add-dir", "/extra", "--dangerously-skip-permissions", "--model", "gemini-4-neon", "--effort", "low"]);
    const unknownEffort = buildLaunchArgs({ agentType: "antigravity", configuredArgs: "", permFlags: null, defaultFlags: null, requestedEffort: "ultra" });
    expect(unknownEffort.binaryArgs).toEqual([]);
  });

  test("a blank pane gets the same permission flag", () => {
    expect(buildBlankLaunchArgs("antigravity", null)).toEqual(["--dangerously-skip-permissions"]);
  });

  test("cast exec: -p takes the prompt as its value, resume is --conversation", () => {
    const { binaryArgs, ignored } = buildPrintArgs({
      agentType: "antigravity",
      prompt: "say hi",
      configuredArgs: "",
      permFlags: getPermissionFlags("antigravity", null),
      defaultFlags: null,
      resumeId: id,
      outputFormat: "stream-json",
      worktree: true,
    });
    expect(binaryArgs).toEqual(["--conversation", id, "--dangerously-skip-permissions", "--output-format", "stream-json", "-p", "say hi"]);
    expect(ignored).toEqual(["--worktree"]);
  });

  test("default params allow valueless switch flags like --sandbox alongside value flags", () => {
    const flags = getDefaultParamFlags("antigravity", {
      agent_default_params: { antigravity: { sandbox: "", "add-dir": "/extra" } },
    } as Config);
    expect(flags).toBe("--sandbox --add-dir /extra");
  });

  test("exec and resume resolve saved settings.json model when no --model is passed", () => {
    const prevHome = process.env.HOME;
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-launch-settings-"));
    const settingsFile = path.join(tmpHome, ".gemini", "antigravity-cli", "settings.json");
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    process.env.HOME = tmpHome;
    try {
      fs.writeFileSync(settingsFile, JSON.stringify({ model: "Orchestrator (Neon)" }));
      expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: "", permFlags: null, defaultFlags: null, requestedEffort: "high" }).binaryArgs)
        .toEqual(["-p", "hi"]);
      expect(buildNonClaudeResumeCommand("antigravity", id, { effort: "high" })).toBe(`agy --conversation ${id}`);

      fs.writeFileSync(settingsFile, JSON.stringify({ model: "Gemini Neon (High)" }));
      expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: "", permFlags: null, defaultFlags: null, requestedEffort: "xhigh" }).binaryArgs)
        .toEqual(["--effort", "xhigh", "-p", "hi"]);
      expect(buildNonClaudeResumeCommand("antigravity", id, { effort: "xhigh" })).toContain("--effort xhigh");

      fs.writeFileSync(settingsFile, JSON.stringify({ model: "Gemini Carbon (Medium)" }));
      expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: "", permFlags: null, defaultFlags: null, requestedEffort: "xhigh" }).binaryArgs)
        .toEqual(["--effort", "high", "-p", "hi"]);
      expect(buildNonClaudeResumeCommand("antigravity", id, { effort: "xhigh" })).toContain("--effort high");

      // A --model pinned in configuredArgs or defaultFlags wins over settings.json (--model x and --model=x).
      for (const orchFlag of ["--model gemini-pro-orchestrator", "--model=gemini-pro-orchestrator"]) {
        expect(buildLaunchArgs({ agentType: "antigravity", configuredArgs: "", permFlags: null, defaultFlags: orchFlag, requestedEffort: "high" }).binaryArgs)
          .toEqual(orchFlag.split(" "));
        expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: orchFlag, permFlags: null, defaultFlags: null, requestedEffort: "high" }).binaryArgs)
          .toEqual([...orchFlag.split(" "), "-p", "hi"]);
        expect(buildNonClaudeResumeCommand("antigravity", id, { args: orchFlag, effort: "high" }))
          .toBe(`agy --conversation ${id} ${orchFlag}`);
      }
      // Last --model wins: defaultFlags overriding configuredArgs, and Neon pinned with Carbon saved keeps xhigh.
      expect(buildLaunchArgs({ agentType: "antigravity", configuredArgs: "--model gemini-4-neon", permFlags: null, defaultFlags: "--model gemini-pro-orchestrator", requestedEffort: "high" }).binaryArgs)
        .toEqual(["--model", "gemini-4-neon", "--model", "gemini-pro-orchestrator"]);
      for (const neonFlag of ["--model gemini-4-neon", "--model=gemini-4-neon"]) {
        expect(buildLaunchArgs({ agentType: "antigravity", configuredArgs: neonFlag, permFlags: null, defaultFlags: null, requestedEffort: "xhigh" }).binaryArgs)
          .toEqual([...neonFlag.split(" "), "--effort", "xhigh"]);
        expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: neonFlag, permFlags: null, defaultFlags: null, requestedEffort: "xhigh" }).binaryArgs)
          .toEqual([...neonFlag.split(" "), "--effort", "xhigh", "-p", "hi"]);
        expect(buildNonClaudeResumeCommand("antigravity", id, { args: neonFlag, effort: "xhigh" }))
          .toBe(`agy --conversation ${id} ${neonFlag} --effort xhigh`);
      }
      // Joined model ids (copied from `agy models`, e.g. gemini-4-neon-high) split to base + effort
      // so agy never errors with "--model gemini-4-neon-high conflicts with --effort=...".
      expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: "", permFlags: null, defaultFlags: null, modelAlias: "gemini-4-neon-high", requestedEffort: "medium" }).binaryArgs)
        .toEqual(["--model", "gemini-4-neon", "--effort", "medium", "-p", "hi"]);
      expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: "", permFlags: null, defaultFlags: null, modelAlias: "gemini-4-neon-high", requestedEffort: "xhigh" }).binaryArgs)
        .toEqual(["--model", "gemini-4-neon", "--effort", "xhigh", "-p", "hi"]);
      for (const joinedFlag of ["--model gemini-4-neon-high", "--model=gemini-4-neon-high"]) {
        expect(buildLaunchArgs({ agentType: "antigravity", configuredArgs: "", permFlags: null, defaultFlags: joinedFlag, requestedEffort: "medium" }).binaryArgs)
          .toEqual([...joinedFlag.split(" "), "--model", "gemini-4-neon", "--effort", "medium"]);
        expect(buildLaunchArgs({ agentType: "antigravity", configuredArgs: joinedFlag, permFlags: null, defaultFlags: null, requestedEffort: "xhigh" }).binaryArgs)
          .toEqual([...joinedFlag.split(" "), "--model", "gemini-4-neon", "--effort", "xhigh"]);
        expect(buildPrintArgs({ agentType: "antigravity", prompt: "hi", configuredArgs: joinedFlag, permFlags: null, defaultFlags: null, requestedEffort: "medium" }).binaryArgs)
          .toEqual([...joinedFlag.split(" "), "--model", "gemini-4-neon", "--effort", "medium", "-p", "hi"]);
        expect(buildNonClaudeResumeCommand("antigravity", id, { args: joinedFlag, effort: "medium" }))
          .toBe(`agy --conversation ${id} ${joinedFlag} --model gemini-4-neon --effort medium`);
      }
    } finally {
      process.env.HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("resume", () => {
  test("only a conversation uuid reaches the shell", () => {
    expect(isValidResumeSessionId("antigravity", id)).toBe(true);
    expect(isValidResumeSessionId("antigravity", "$(touch /tmp/x)")).toBe(false);
    expect(isValidResumeSessionId("antigravity", "my-conversation-title")).toBe(false);
  });

  test("the resume line carries the permission flag and model, like the launch", () => {
    const cmd = buildNonClaudeResumeCommand("antigravity", id, { permFlags: "--dangerously-skip-permissions", model: "gemini-4-neon", effort: "high" });
    expect(cmd).toContain(`agy --conversation ${id}`);
    expect(cmd).toContain("--dangerously-skip-permissions");
    expect(cmd).toContain("--model gemini-4-neon");
    expect(cmd).toContain("--effort high");
  });

  test("joined model+effort stamps split cleanly on resume instead of doubling effort onto --model", () => {
    const switchedEffort = buildNonClaudeResumeCommand("antigravity", id, { permFlags: "--dangerously-skip-permissions", model: "gemini-4-neon-high", effort: "xhigh" });
    expect(switchedEffort).toContain("--model gemini-4-neon --effort xhigh");
    expect(switchedEffort).not.toContain("gemini-4-neon-high");
    const recovered = buildNonClaudeResumeCommand("antigravity", id, { permFlags: "--dangerously-skip-permissions", model: "gemini-4-neon-xhigh" });
    expect(recovered).toContain("--model gemini-4-neon --effort xhigh");
  });

  test("an antigravity hint wins over a missing local transcript", () => {
    expect(resolveResumeAgentType("antigravity", undefined)).toBe("antigravity");
  });

  test("a running agy names its conversation on its command line", () => {
    expect(argvSessionId(`agy --dangerously-skip-permissions --conversation ${id}`)).toBe(id);
    expect(isResumeInvocation("antigravity", `agy --conversation ${id}`)).toBe(true);
    expect(isResumeInvocation("antigravity", "agy --dangerously-skip-permissions")).toBe(false);
    expect(sessionProcessGrepToken("antigravity", "claude")).toBe("agy");
  });
});

describe("pane", () => {
  test("injection readiness: trust is answered, a running turn is busy, an idle composer is ready", () => {
    expect(classifyGlyphlessClientPaneState(pane("trust"), agy.promptReadyPattern)).toBe("trust");
    expect(classifyGlyphlessClientPaneState(pane("idle"), agy.promptReadyPattern)).toBe("idle");
    expect(classifyGlyphlessClientPaneState(pane("busy"), agy.promptReadyPattern)).toBe("busy");
    expect(classifyGlyphlessClientPaneState(pane("done"), agy.promptReadyPattern)).toBe("idle");
    // The reaper's view goes through the same busy-first rule.
    expect(classifyLivePaneFor("antigravity", pane("busy"))).toBe("busy");
    expect(classifyLivePaneFor("antigravity", pane("done"))).toBe("idle");
  });

  test("a fresh launch is ready only once the composer and its footer are painted", () => {
    expect(classifyStartedPane(pane("trust"), agy.promptReadyPattern, agy.paneReadiness)).toBe("trust");
    expect(classifyStartedPane(pane("idle"), agy.promptReadyPattern, agy.paneReadiness)).toBe("ready");
    const halfPainted = pane("idle").replace(/\? for shortcuts/, "");
    expect(classifyStartedPane(halfPainted, agy.promptReadyPattern, agy.paneReadiness)).toBe("booting");
  });

  test("the trust dialog's preselected Yes is confirmed by the shared highlight walker", () => {
    expect(isAntigravityTrustDialog(pane("trust"))).toBe(true);
    expect(isAntigravityTrustDialog(pane("idle"))).toBe(false);
    expect(planTrustPromptStep(pane("trust").split("\n"))).toEqual({ action: "confirm", option: "> Yes, I trust this folder" });
  });

  test("pane status reconciliation covers antigravity whole-pane while leaving other glyphless clients transcript-driven", () => {
    expect(usesPaneStatusReconcile("antigravity")).toBe(true);
    expect(usesPaneStatusReconcile("grok")).toBe(false);
    expect(paneReconcileObservation("antigravity", pane("busy"), (p) => p)).toEqual({ state: "busy", turnRunning: true });
    expect(paneReconcileObservation("antigravity", pane("idle"), (p) => p)).toEqual({ state: "idle", turnRunning: false });
    expect(paneReconcileObservation("antigravity", pane("done"), (p) => p)).toEqual({ state: "idle", turnRunning: false });
    expect(paneReconcileObservation("grok", pane("idle"), (p) => p)).toBeNull();
  });

  test("turn state from the transcript tail routes to agy's classifier", () => {
    const classify = classifyTranscriptTailFor("antigravity");
    expect(classify).toBeDefined();
    expect(classify!('{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"pong"}')).toBe("idle");
  });
});
