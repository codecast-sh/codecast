import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  antigravityDefaultLabel,
  planAntigravitySettingsModel,
  reconcileAntigravitySettingsModel,
} from "./antigravityDefaultModel.js";

const temps: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-default-model-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("antigravityDefaultLabel", () => {
  test("prefers live agy models label map and falls back to curated labels", () => {
    expect(antigravityDefaultLabel({ antigravity: "gemini-4-neon" }, {})).toBe("Gemini Neon (High)");
    expect(antigravityDefaultLabel({ antigravity: "gemini-4-carbon" }, {})).toBe("Gemini Carbon (Medium)");
    expect(antigravityDefaultLabel({ antigravity: "gemini-pro-orchestrator-neon" }, {})).toBe("Orchestrator (Neon)");
    expect(antigravityDefaultLabel({ antigravity: "claude-opus-5-5" }, { "claude-opus-5-5": "Claude Opus 5.5 (Medium)" })).toBe("Claude Opus 5.5 (Medium)");
    expect(antigravityDefaultLabel({ antigravity: "default" }, {})).toBeUndefined();
    expect(antigravityDefaultLabel({}, {})).toBeUndefined();
  });
});

describe("planAntigravitySettingsModel", () => {
  test("updates model while keeping other settings intact", () => {
    const before = JSON.stringify({ model: "Gemini Hydrogen (High)", trustedWorkspaces: ["/repo"] });
    const next = planAntigravitySettingsModel(before, "Gemini Neon (High)");
    expect(JSON.parse(next!)).toEqual({ model: "Gemini Neon (High)", trustedWorkspaces: ["/repo"] });
  });

  test("preserves the user's effort level when already on the same model family", () => {
    const before = JSON.stringify({ model: "Gemini Neon (XHigh)" });
    expect(planAntigravitySettingsModel(before, "Gemini Neon (High)")).toBeNull();
  });

  test("switches between distinct orchestrator presets", () => {
    const before = JSON.stringify({ model: "Orchestrator (Carbon)" });
    const next = planAntigravitySettingsModel(before, "Orchestrator (Neon)");
    expect(JSON.parse(next!)).toEqual({ model: "Orchestrator (Neon)" });
  });

  test("leaves missing or unparseable settings untouched", () => {
    expect(planAntigravitySettingsModel(null, "Gemini Neon (High)")).toBeNull();
    expect(planAntigravitySettingsModel("{bad json", "Gemini Neon (High)")).toBeNull();
  });
});

describe("reconcileAntigravitySettingsModel", () => {
  test("writes settings.json only when present and out of sync", () => {
    const home = tempDir();
    expect(reconcileAntigravitySettingsModel({ antigravity: "gemini-4-neon" }, home, {})).toBe(false);
    const dir = path.join(home, ".gemini", "antigravity-cli");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ model: "Gemini Hydrogen (High)", trustedWorkspaces: ["/w"] }, null, 2));

    expect(reconcileAntigravitySettingsModel({ antigravity: "gemini-4-neon" }, home, {})).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({
      model: "Gemini Neon (High)",
      trustedWorkspaces: ["/w"],
    });
    // Second run is a no-op.
    expect(reconcileAntigravitySettingsModel({ antigravity: "gemini-4-neon" }, home, {})).toBe(false);
  });
});
