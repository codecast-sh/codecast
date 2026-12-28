/**
 * Claude's settings.json on a host: the laptop's settings over the host's own,
 * with what belongs to the host pinned back (its codecast hooks, model, env
 * keys and how long it keeps session records). Pure; apply.ts writes the file.
 */

import { FORCE_PERSISTENCE_VAR } from "../../agentEnv.js";
import { isCodecastHookCommand } from "../../codecastOwned.js";
import { dropCodecastHooks, filterHookItem, type HookGroup } from "./transform.js";

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Laptop over host, key by key; arrays and scalars are replaced. */
export function deepMerge(current: unknown, mirrored: unknown): unknown {
  if (isPlainObject(current) && isPlainObject(mirrored)) {
    const out: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(mirrored)) out[k] = deepMerge(current[k], v);
    return out;
  }
  return mirrored === undefined ? current : mirrored;
}

/**
 * Re-pin the host's codecast hook entries into a (laptop-stripped) hooks
 * table: per event, the host's own groups first — each kept in its own
 * shape (installHookScript's `matcher: ""` group, orchestration's
 * matcher-less and `implementer|reviewer|critic` groups), reduced to its
 * codecast entries — then the laptop's groups. Keeping the shapes is what
 * lets the host's installers find their entries again and a second apply
 * reproduce the file byte for byte.
 */
export function pinCodecastHooks(mirroredHooks: unknown, currentHooks: unknown, home: string): Record<string, HookGroup[]> | undefined {
  const laptop: Record<string, HookGroup[]> = dropCodecastHooks(mirroredHooks, home) ?? {};
  const out: Record<string, HookGroup[]> = {};
  if (isPlainObject(currentHooks)) {
    for (const [event, groups] of Object.entries(currentHooks)) {
      if (!Array.isArray(groups)) continue;
      const own: HookGroup[] = [];
      for (const g of groups as HookGroup[]) {
        const kept = filterHookItem(g, (h) => isCodecastHookCommand(h?.command, home));
        if (kept) own.push(kept);
      }
      if (own.length) out[event] = own;
    }
  }
  for (const [event, groups] of Object.entries(laptop)) out[event] = [...(out[event] ?? []), ...groups];
  return Object.keys(out).length ? out : undefined;
}

/** A mirror never shortens how long this host keeps Claude's session records: a held host is set to keep them all (hosts/recordsHold.ts), and a lower value deletes them. The longer of the two stands. */
export function keepLongerCleanup(merged: Record<string, unknown>, ...from: Record<string, unknown>[]): void {
  const days = from.map((s) => s.cleanupPeriodDays).filter((d): d is number => typeof d === "number");
  if (days.length) merged.cleanupPeriodDays = Math.max(...days);
}

/**
 * settings.json for the host: deepMerge(current, mirrored), then the host's
 * pins — its codecast hooks, the persistence env, any env key the agent-auth
 * manifest lists, `model`, `skipDangerousModePermissionPrompt` — and the longer
 * of the two `cleanupPeriodDays`.
 */
export function mergeClaudeSettings(
  mirrored: unknown,
  current: unknown,
  home: string,
  pinnedEnvKeys: readonly string[] = [],
): Record<string, unknown> {
  const cur = isPlainObject(current) ? current : {};
  const mir = isPlainObject(mirrored) ? mirrored : {};
  const merged = deepMerge(cur, mir) as Record<string, unknown>;
  const hooks = pinCodecastHooks(mir.hooks, cur.hooks, home);
  if (hooks) merged.hooks = hooks; else delete merged.hooks;
  const env: Record<string, unknown> = isPlainObject(merged.env) ? { ...merged.env } : {};
  const curEnv = isPlainObject(cur.env) ? cur.env : {};
  env[FORCE_PERSISTENCE_VAR] = "1";
  for (const key of pinnedEnvKeys) if (curEnv[key] !== undefined) env[key] = curEnv[key];
  merged.env = env;
  if (cur.model !== undefined) merged.model = cur.model;
  if (cur.skipDangerousModePermissionPrompt !== undefined) merged.skipDangerousModePermissionPrompt = cur.skipDangerousModePermissionPrompt;
  keepLongerCleanup(merged, cur, mir);
  return merged;
}
