import * as fs from "node:fs";
import * as path from "node:path";
import { SNIPPET_CATALOG } from "@codecast/shared/contracts";

/**
 * The codecast features a machine has switched on: every snippet catalog
 * switch, and the stable-context mode. The laptop's travel in the mirror
 * header, so the host's refresh installs the same instruction sections,
 * skills and hooks the laptop's agents have (2026-09-29: a host provisioned
 * with three of nineteen had no task, memory, publish or skills guidance).
 */
export const FEATURE_KEYS: readonly string[] = [...new Set(SNIPPET_CATALOG.map((d) => d.enabledKey)), "stable_mode"];

/** A feature that turns on by itself (texting, with a paired phone) reads a false as the person's no, so a laptop that has not decided sends nothing. */
const SELF_ENABLING = new Set(SNIPPET_CATALOG.filter((d) => d.needs).map((d) => d.enabledKey));

export function featureSwitches(config: Record<string, unknown> | null | undefined): Record<string, boolean | string> {
  const out: Record<string, boolean | string> = {};
  for (const key of FEATURE_KEYS) {
    const value = config?.[key];
    if (key === "stable_mode") { if (value === "solo" || value === "team" || value === "off") out[key] = value; }
    else if (SELF_ENABLING.has(key)) { if (typeof value === "boolean") out[key] = value; }
    else out[key] = value === true;
  }
  return out;
}

/** Take the laptop's feature switches into the host's config, keeping every other key; true when anything changed. */
export function adoptFeatureSwitches(home: string, features: Record<string, unknown> | undefined): boolean {
  if (!features) return false;
  const file = path.join(home, ".codecast", "config.json");
  let config: Record<string, unknown>;
  try { config = JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return false; }
  let changed = false;
  for (const [key, value] of Object.entries(featureSwitches(features))) {
    if (!(key in features) || config[key] === value || (value === false && config[key] === undefined)) continue;
    config[key] = value;
    changed = true;
  }
  if (!changed) return false;
  const tmp = `${file}.cast-features-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  return true;
}
