import { AGY_INSTALL_KEPT_SH } from "./agyUpdates.js";
import { describe, expect, test } from "bun:test";
import { buildAgyModelLabelMap, parseAgyModelEntries, parseAgyModels } from "./modelInventory.js";
import { buildLaunchArgs, getPermissionFlags } from "./launchCommand.js";
import { clientInstallSnippet } from "./cloud/hostTools.js";
import { INSTALLABLE_CLIENTS } from "./remote/agentAuth.js";

// `agy models` on a starter-quota account (agy 1.5.14, 2026-11-21).
const STARTER = `Fetching available models...
gemini-3.8-flash-high\tGemini 3.8 Flash (High)
gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)
gemini-3.8-flash-low\tGemini 3.8 Flash (Low)
claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)
claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`;

// `agy models` on a full Google AI Ultra account (agy 1.6.3, 2026-12-23).
const ULTRA_163 = `gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-carbon-high\tGemini Carbon (High)
gemini-4-carbon-low\tGemini Carbon (Low)
gemini-helium-high\tGemini Helium (High)
gemini-helium-xhigh\tGemini Helium (XHigh)
gemini-helium-medium\tGemini Helium (Medium)
gemini-helium-low\tGemini Helium (Low)
gemini-4-hydrogen-high\tGemini Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)
`;

describe("antigravity model inventory and launch flags", () => {
  test("`agy models` becomes the account's base ids, best first, including non-numeric ids", () => {
    expect(parseAgyModels(STARTER)).toEqual(["gemini-3.8-flash", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"]);
    expect(parseAgyModels(ULTRA_163)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-helium",
      "gemini-4-hydrogen",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]);
    // Also parses TTY space-aligned output with spinner carriage returns.
    expect(parseAgyModels("\r⠋ Fetching available models...\rgemini-helium-high            Gemini Helium (High)\ngemini-helium-low             Gemini Helium (Low)\n")).toEqual([
      "gemini-helium",
    ]);
  });

  test("builds id-to-label map for settings.json default-model reconciliation", () => {
    const labels = buildAgyModelLabelMap(parseAgyModelEntries(ULTRA_163));
    expect(labels["gemini-4-neon"]).toBe("Gemini Neon (High)");
    expect(labels["gemini-4-neon-xhigh"]).toBe("Gemini Neon (XHigh)");
    expect(labels["gemini-4-carbon"]).toBe("Gemini Carbon (Medium)");
    expect(labels["gemini-helium"]).toBe("Gemini Helium (High)");
    expect(labels["gemini-pro-orchestrator-neon"]).toBe("Orchestrator (Neon)");
    expect(labels["claude-opus-5-5"]).toBe("Claude Opus 5.5 (Medium)");
    expect(labels["claude-sonnet-5-5"]).toBe("Claude Sonnet 5.5 (Medium)");
    expect(labels["claude-opus-5-5-high"]).toBe("Claude Opus 5.5 (High)");
  });

  const launch = (modelAlias: string, requestedEffort = "high") =>
    buildLaunchArgs({ agentType: "antigravity", configuredArgs: "", permFlags: null, defaultFlags: null, modelAlias, requestedEffort }).binaryArgs;
  test("--effort rides adjustable models, clamps xhigh on high-capped models, and skips non-adjustable models", () => {
    expect(launch("gemini-4-neon", "xhigh")).toEqual(["--model", "gemini-4-neon", "--effort", "xhigh"]);
    expect(launch("gemini-helium", "xhigh")).toEqual(["--model", "gemini-helium", "--effort", "xhigh"]);
    expect(launch("gemini-4-carbon", "xhigh")).toEqual(["--model", "gemini-4-carbon", "--effort", "high"]);
    expect(launch("claude-opus-5-5", "high")).toEqual(["--model", "claude-opus-5-5", "--effort", "high"]);
    expect(launch("claude-opus-5-5", "xhigh")).toEqual(["--model", "claude-opus-5-5", "--effort", "high"]);
    expect(launch("claude-sonnet-5-5", "medium")).toEqual(["--model", "claude-sonnet-5-5", "--effort", "medium"]);
    expect(launch("gemini-pro-orchestrator-neon", "high")).toEqual(["--model", "gemini-pro-orchestrator-neon"]);
    expect(launch("gemini-pro-orchestrator", "high")).toEqual(["--model", "gemini-pro-orchestrator"]);
    expect(launch("claude-sonnet-4-6", "high")).toEqual(["--model", "claude-sonnet-4-6"]);
    expect(launch("gpt-oss-120b-medium", "high")).toEqual(["--model", "gpt-oss-120b-medium"]);
  });

  test("permission flags support bypass (default), auto (--mode auto), and default (no flags)", () => {
    expect(getPermissionFlags("antigravity", {})).toBe("--dangerously-skip-permissions");
    expect(getPermissionFlags("antigravity", { agent_permission_modes: { antigravity: "bypass" } })).toBe("--dangerously-skip-permissions");
    expect(getPermissionFlags("antigravity", { agent_permission_modes: { antigravity: "auto" } })).toBe("--mode auto");
    expect(getPermissionFlags("antigravity", { agent_permission_modes: { antigravity: "default" } })).toBeNull();
  });

  test("no-model launch respects saved settings.json model caps", () => {
    const noModel = (requestedEffort: string, antigravitySettingsModel?: string | null) =>
      buildLaunchArgs({ agentType: "antigravity", configuredArgs: "", permFlags: null, defaultFlags: null, requestedEffort, antigravitySettingsModel }).binaryArgs;
    expect(noModel("high", "Orchestrator (Neon)")).toEqual([]);
    expect(noModel("xhigh", "Gemini Carbon (Medium)")).toEqual(["--effort", "high"]);
    expect(noModel("xhigh", "Gemini Neon (High)")).toEqual(["--effort", "xhigh"]);
    expect(noModel("xhigh", null)).toEqual(["--effort", "high"]);
  });

  test("cloud hosts install agy with Google's installer and probe the agy binary", () => {
    expect(INSTALLABLE_CLIENTS).toContain("agy");
    expect(clientInstallSnippet("agy", "1.5.14")).toBe(
      "command -v agy >/dev/null 2>&1 || " + AGY_INSTALL_KEPT_SH + " || (curl -fsSL --connect-timeout 10 --max-time 300 https://antigravity.google/cli/install.sh | bash) >/dev/null 2>&1",
    );
  });
});
