// The agent a run's hand starts as. A flow names one, and a machine whose accounts for it are used up started the hand
// on it all the same: on 2026-12-30 every reviewer began on a Codex login known to be spent until Jan 6, answered with
// the limit in seconds, and sat five minutes before it went on as Claude (HandRelay), change after change.
import type { AccountUsageRow } from "../usageCommand.js";

type Hand = "claude_code" | "codex";
const OTHER: Record<string, Hand> = { codex: "claude_code", claude_code: "codex" };
const PROVIDER: Record<Hand, string> = { claude_code: "claude", codex: "codex" };

/** Whether this machine can work as `agent` now: false once the login in use is spent and no other can be switched to, null when no reading says. */
export function hasRoom(agent: Hand, rows: readonly AccountUsageRow[]): boolean | null {
  const own = rows.filter((r) => r.provider === PROVIDER[agent] && !r.source);
  if (own.some((r) => r.has_room === true && r.reading === "known" && (r.active || r.switch_target))) return true;
  return own.find((r) => r.active)?.has_room === false ? false : null;
}

/** This machine's saved accounts with their usage, as `cast usage --all` lists them. */
async function readRows(): Promise<AccountUsageRow[]> {
  const [{ buildAccountUsage, loadUsageProfiles }, { buildCodexUsageRows, loadLocalCodexUsageProfiles }] = await Promise.all([import("../usageCommand.js"), import("../codexUsageRows.js")]);
  const now = Date.now();
  return [...buildAccountUsage(await loadUsageProfiles(), now), ...buildCodexUsageRows(loadLocalCodexUsageProfiles(), now)];
}

/**
 * The agent to start a hand as: the one its station names, or the other one when the named one is known to be out of
 * usage here and the other is known to have room. With both spent, or nothing known, the named one starts and
 * HandRelay moves it as before.
 */
export async function agentWithRoom(named: string, read: () => Promise<AccountUsageRow[]> = readRows): Promise<string> {
  const other = OTHER[named];
  if (!other) return named;
  const rows = await read().catch(() => []);
  return hasRoom(named as Hand, rows) === false && hasRoom(other, rows) === true ? other : named;
}
