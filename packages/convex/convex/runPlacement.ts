// Whether a machine takes a run placed on it by name (`cast flow run --device`): the one answer createFromCli starts by
// and `cast flow run` asks for before it makes anything, dry run included (ct-117714).
import { recordsRefusal } from "./lib/recordsMachine";
import { v } from "convex/values";
import { agentDisplayName, deviceDisplayName } from "@codecast/shared/contracts";
import { verifyApiToken } from "./apiTokens";
import type { Id } from "./_generated/dataModel";
import { query } from "./functions";
import { flowAgents, missingAgentOn } from "./lib/linePlacement";
import { placeRunOnDevice, type DevicePlace } from "./lib/runDevicePlace";
import { isLineRunSlug } from "./workflows";

type RunNeeds = { needs: readonly string[]; lineRun: boolean; flow: string | undefined; now: number };

/** Why this machine is no place for the run, or null: no sign-in for an agent its flow starts, or held from line runs by an operator. */
export function unfitFor(device: any, o: RunNeeds): string | null {
  const missing = missingAgentOn(device, o.needs, o.now);
  if (missing) return `${deviceDisplayName(device)} has no ${agentDisplayName(missing.agent)} sign-in, which ${o.flow} needs (\`${missing.login}\` there)`;
  return o.lineRun && device.line_hold ? `${deviceDisplayName(device)} is held from line runs (${device.line_hold.why ?? "an operator's hold"})` : null;
}

/** The run's place on the caller's machine `target`, in its checkout of `origin`, or why it takes no part of the run. */
export async function placeNamedRun(ctx: { db: any }, userId: Id<"users">, o: RunNeeds & { target: string; asker?: string; project_path?: string; origin?: string }): Promise<DevicePlace> {
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const place = placeRunOnDevice({ devices, target: o.target, asker: o.asker, project_path: o.project_path, origin: o.origin, now: o.now });
  // A machine reserved for its records takes no new run (lib/recordsMachine), named by --device or by a setting.
  const records = "refusal" in place ? null : recordsRefusal(place.row);
  if (records) return { refusal: records };
  const unfit = "refusal" in place ? null : unfitFor(place.row, o);
  return unfit ? { refusal: unfit } : place;
}

/** What createFromCli would say to this placement, starting nothing. `nodes` is the graph the run would push. */
export const check = query({
  args: {
    api_token: v.string(),
    place_device: v.string(),
    place_origin: v.optional(v.string()),
    workflow_name: v.string(),
    nodes: v.array(v.object({ type: v.optional(v.string()), agent: v.optional(v.string()) })),
    serves: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ refusal: string } | { project_path: string }> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new Error("Unauthorized");
    const place = await placeNamedRun(ctx, auth.userId, {
      target: args.place_device, origin: args.place_origin,
      needs: flowAgents(args.nodes), lineRun: isLineRunSlug(args.workflow_name) || !!args.serves, flow: args.workflow_name, now: Date.now(),
    });
    return "refusal" in place ? place : { project_path: place.project_path };
  },
});
