import * as fs from "fs";
import * as path from "path";
import { findModelOption } from "@codecast/shared/contracts";
import { writeHarnessFile } from "./harness.js";
import { currentAgyModelLabels } from "./modelInventory.js";

// Keeps the `model` key of ~/.gemini/antigravity-cli/settings.json in step with
// the user's codecast default for antigravity (users.default_models.antigravity,
// delivered on every heartbeat), mirroring claudeDefaultModel.ts. agy stores
// `settings.json`'s `model` as the display label from `agy models` (e.g.
// "Gemini Neon (High)"), verified live on agy 1.6.3. No codecast default = leave
// the file alone.

const FALLBACK_AGY_LABELS: Record<string, string> = {
  "gemini-4-neon": "Gemini Neon (High)",
  "gemini-4-carbon": "Gemini Carbon (Medium)",
  "gemini-helium": "Gemini Helium (High)",
  "gemini-4-hydrogen": "Gemini Hydrogen (High)",
  "gemini-pro-orchestrator-neon": "Orchestrator (Neon)",
  "gemini-pro-orchestrator": "Orchestrator (Carbon)",
  "claude-opus-5-5": "Claude Opus 5.5 (Medium)",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 (Medium)",
};

const LABEL_EFFORT_SUFFIX_RE = /\s+\((?:Low|Medium|High|XHigh|Max)\)$/;

function labelFamily(label: string): string {
  return label.replace(LABEL_EFFORT_SUFFIX_RE, "");
}

/** The settings.json label for a codecast default key ("gemini-4-neon" ->
 *  "Gemini Neon (High)"; unset, "default", or unknown -> undefined). */
export function antigravityDefaultLabel(
  defaultModels: Record<string, string> | undefined,
  labelMap: Record<string, string> = currentAgyModelLabels(),
): string | undefined {
  const key = defaultModels?.antigravity;
  if (!key || key === "default") return undefined;
  const alias = findModelOption("antigravity", key)?.cliAlias;
  if (!alias) return undefined;
  return labelMap[alias] ?? labelMap[key] ?? FALLBACK_AGY_LABELS[alias];
}

/** Pure planner: the new file text, or null when nothing needs writing.
 *  Preserves the user's chosen effort variant when settings.json is already on
 *  the same model family (e.g. "Gemini Neon (XHigh)" when the default is
 *  "gemini-4-neon" / "Gemini Neon (High)"). */
export function planAntigravitySettingsModel(
  text: string | null,
  desiredLabel: string | undefined,
): string | null {
  if (!desiredLabel || text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.model === "string") {
    if (record.model === desiredLabel) return null;
    if (LABEL_EFFORT_SUFFIX_RE.test(desiredLabel) && labelFamily(record.model) === labelFamily(desiredLabel)) {
      return null;
    }
  }
  return `${JSON.stringify({ ...record, model: desiredLabel }, null, 2)}\n`;
}

/** Reconcile ~/.gemini/antigravity-cli/settings.json on disk. Returns true when it wrote. */
export function reconcileAntigravitySettingsModel(
  defaultModels: Record<string, string> | undefined,
  home: string = process.env.HOME || "",
  labelMap?: Record<string, string>,
): boolean {
  const desiredLabel = antigravityDefaultLabel(defaultModels, labelMap);
  if (!desiredLabel) return false;
  const file = path.join(home, ".gemini", "antigravity-cli", "settings.json");
  let text: string | null = null;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return false;
  }
  const next = planAntigravitySettingsModel(text, desiredLabel);
  if (next === null) return false;
  writeHarnessFile(file, next, "model");
  return true;
}
