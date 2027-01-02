// The runway `cast usage --all` prints under each provider's accounts, loaded
// only when that command runs: the web's own calculation, so both say the same.
import { formatCountdown } from "@codecast/shared/contracts";
import { needsAccount, poolRunway, type ProviderPool, type Runway } from "@codecast/shared/contracts/accountRunway";
import type { AccountUsageRow } from "./usageCommand.js";

/** A provider's runway as each of its rows carries it: whether to add an account, and the whole of it in one line. */
export type RowRunway = Omit<Runway, "line"> & { add_account: boolean; summary: string };

/** The person's accounts per provider with their pace, from the server (usageHistory.pool): what the web's runway reads. */
export async function loadProviderPools(): Promise<ProviderPool[]> {
  try {
    const { convexClient } = await import("./remote/convexClient.js");
    const b = await convexClient({ timeoutMs: 10_000 });
    return (await b.client.query("usageHistory:pool", { api_token: b.token })) ?? [];
  } catch {
    // The rows stand without it: an older server, or none reachable.
    return [];
  }
}

/** Each saved account's row with its provider's runway. */
export function withRunways(rows: AccountUsageRow[], pools: readonly ProviderPool[], now: number): AccountUsageRow[] {
  const runways = new Map(pools.map((p) => {
    const { line: _line, ...runway } = poolRunway(p, now);
    return [p.provider as string, { ...runway, add_account: needsAccount(runway), summary: describeRunway(runway, p.provider, now) }];
  }));
  return rows.map((r) => (!r.source && runways.has(r.provider) ? { ...r, pool_runway: runways.get(r.provider)! } : r));
}

/** The runway in one line. With nothing to do about it, only how long the room lasts. */
function describeRunway(r: Omit<Runway, "line">, provider: ProviderPool["provider"], now: number): string {
  const room = `${r.with_room} of ${r.accounts} account${r.accounts === 1 ? "" : "s"} with room${r.unread ? ` (${r.unread} with no recent reading)` : ""}`;
  const back = r.room_at ? `the next reset that helps is in ${formatCountdown(r.room_at - now)}` : "no known reset helps";
  const add = needsAccount(r) ? `. Add an account: ${provider === "codex" ? "cast accounts codex add" : "Settings > Account pool"}` : "";
  switch (r.state) {
    case "none": return "no account here may carry sessions";
    case "empty": return `${r.unread ? `no account is known to have room (${r.unread} of ${r.accounts} with no recent reading)` : "no account has room"}; ${back}${add}`;
    case "unknown": return `no account is known to have room, and ${r.unread} of ${r.accounts} ${r.unread === 1 ? "has" : "have"} no recent reading`;
    case "short": return `${room}; at the last day's pace they run out in ${formatCountdown(r.dry_at! - now)}, and ${back}${add}`;
    case "measuring": return `${room}; the pace is still being measured`;
    case "lasts": return `${room}; at the last day's pace resets keep up for the next 7 days`;
  }
}
