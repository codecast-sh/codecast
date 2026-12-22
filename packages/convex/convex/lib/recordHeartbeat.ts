import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";

export type DaemonBeat = FunctionArgs<typeof api.users.daemonHeartbeat>;

/**
 * Record a daemon's beat, without the fields this server does not know when it
 * is refused for them. A daemon ahead of the server (a release that landed
 * first, or one run from a working tree) names such fields, and refusing every
 * beat over one makes a live machine read offline and stop getting its
 * commands (prod, 2026-12-22, `can_switch` in codex_accounts).
 *
 * Convex checks arguments before the mutation runs, so a refused beat wrote
 * nothing. The validators load only then: http.ts instantiates its static
 * imports on every request (lib/lazyHttp.ts), and theirs reach the shared
 * contracts.
 */
export async function recordHeartbeat(ctx: ActionCtx, beat: DaemonBeat): Promise<FunctionReturnType<typeof api.users.daemonHeartbeat>> {
  try {
    return await ctx.runMutation(api.users.daemonHeartbeat, beat);
  } catch (err) {
    const { knownBeat } = await import("./heartbeatArgs");
    const known = knownBeat(beat);
    if (known.dropped.length === 0) throw err;
    console.warn(`[heartbeat] ${beat.device_id?.slice(0, 8) ?? "an unnamed device"} (cast ${beat.version}) sent fields this server does not know, left out: ${known.dropped.join(", ").slice(0, 300)}`);
    return await ctx.runMutation(api.users.daemonHeartbeat, known.beat);
  }
}
