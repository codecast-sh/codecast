import type { RegisteredMutation } from "convex/server";
import type { ObjectType } from "convex/values";
import { api } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import type { daemonHeartbeat } from "../users";
import type { daemonHeartbeatArgs } from "./deviceBeat";

// Read from the mutation and its validators, never from `typeof api`: `api` names this file too, so its types would
// loop through themselves and turn into `any` wherever `api` is used.
export type DaemonBeat = ObjectType<typeof daemonHeartbeatArgs>;
type BeatReply = typeof daemonHeartbeat extends RegisteredMutation<"public", any, infer R> ? Awaited<R> : never;

/** Fields of a raw beat body that are left out when they have the wrong type, so one bad report never refuses the beat. */
export function wellTypedBeatFields(body: Record<string, any>): Pick<DaemonBeat, "cloud_agent_blocks" | "opencode_store_unreadable"> {
  return {
    cloud_agent_blocks: Array.isArray(body.cloud_agent_blocks) ? body.cloud_agent_blocks : undefined,
    opencode_store_unreadable: typeof body.opencode_store_unreadable === "boolean" ? body.opencode_store_unreadable : undefined,
  };
}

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
export async function recordHeartbeat(ctx: ActionCtx, beat: DaemonBeat): Promise<BeatReply> {
  try {
    return await ctx.runMutation(api.users.daemonHeartbeat, beat);
  } catch (err) {
    const { knownBeat } = await import("./knownBeat");
    const known = knownBeat(beat);
    if (known.dropped.length === 0) throw err;
    console.warn(`[heartbeat] ${beat.device_id?.slice(0, 8) ?? "an unnamed device"} (cast ${beat.version}) sent fields this server does not know, left out: ${known.dropped.join(", ").slice(0, 300)}`);
    return await ctx.runMutation(api.users.daemonHeartbeat, known.beat);
  }
}
