// Whether a machine takes a run placed on it by name (`cast flow run --device`): the one answer createFromCli starts by
// and `cast flow run` asks for before it makes anything, dry run included (ct-117714).
import { v } from "convex/values";
import { agentDisplayName, deviceDisplayName, normalizeGitOrigin } from "@codecast/shared/contracts";
import { verifyApiToken } from "./apiTokens";
import type { Id } from "./_generated/dataModel";
import { query } from "./functions";
import { recordedRepoForFolder } from "./lib/checkoutRepository";
import { flowRepository } from "./lib/flowRoute";
import { checkoutOriginOf, flowAgents, missingAgentOn } from "./lib/linePlacement";
import { ANY_MACHINE, placeAnywhere } from "./lib/anyMachine";
import { placeRunOnDevice, type DevicePlace } from "./lib/runDevicePlace";
import { isLineRunSlug } from "./workflows";

type RunNeeds = { needs: readonly string[]; lineRun: boolean; flow: string | undefined; /** The repository its flow belongs to (flowRoute.flowRepository). */ repository?: string; now: number };

/** The person's own flow of that name, which a start that names no row runs. */
export const flowNamed = async (ctx: { db: any }, userId: Id<"users">, name: string | undefined): Promise<any> =>
  (await ctx.db.query("workflows").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect()).find((w: any) => w.name === name);

/** The repository of the folder a run was asked for from: what its machine reports, else what the person's sessions
 *  there recorded, since a machine can hold a checkout it does not report. */
export async function askedCheckout(ctx: { db: any }, device: any, userId: Id<"users">, folder: string | undefined): Promise<string | null> {
  return checkoutOriginOf(device, folder) ?? normalizeGitOrigin((await recordedRepoForFolder(ctx, userId, folder ?? null))?.git_remote_url ?? "");
}

/** Why this machine is no place for the run, or null: no sign-in for an agent its flow starts, held from line runs by an
 *  operator, or `checkout`, the repository the run would work in there, is not known to be the flow's own. `device` is
 *  null for an asking machine with no row, which leaves only its folder to judge. */
export function unfitFor(device: any, o: RunNeeds & { checkout: string | null; folder?: string }): string | null {
  const missing = device && missingAgentOn(device, o.needs, o.now);
  if (missing) return `${deviceDisplayName(device)} has no ${agentDisplayName(missing.agent)} sign-in, which ${o.flow} needs (\`${missing.login}\` there)`;
  if (o.lineRun && device?.line_hold) return `${deviceDisplayName(device)} is held from line runs (${device.line_hold.why ?? "an operator's hold"})`;
  if (!o.repository || o.checkout === o.repository) return null;
  return `${o.flow} runs in ${o.repository}, and ${o.checkout ? `it was asked for from a checkout of ${o.checkout}` : `nothing says which repository ${o.folder || "the folder it was asked for from"} is in`}`;
}

/** The run's place on the caller's machine `target` (or on any that can: ANY_MACHINE), in its checkout of `origin`, or why it takes no part of the run. */
export async function placeNamedRun(ctx: { db: any }, userId: Id<"users">, o: RunNeeds & { target: string; asker?: string; project_path?: string; origin?: string }): Promise<DevicePlace> {
  // No machine is picked for a checkout its flow does not belong to.
  const foreign = o.target === ANY_MACHINE ? unfitFor(null, { ...o, checkout: normalizeGitOrigin(o.origin ?? "") }) : null;
  if (foreign) return { refusal: foreign };
  if (o.target === ANY_MACHINE) return placeAnywhere(ctx, userId, { origin: o.origin, needs: o.needs, tried: o.asker ? [o.asker] : [], now: o.now });
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const place = placeRunOnDevice({ devices, target: o.target, asker: o.asker, project_path: o.project_path, origin: o.origin, now: o.now });
  if ("refusal" in place) return place;
  const checkout = normalizeGitOrigin(o.origin ?? "") ?? (o.repository ? await askedCheckout(ctx, place.row, userId, place.project_path) : null);
  const unfit = unfitFor(place.row, { ...o, checkout, folder: place.project_path });
  return unfit ? { refusal: unfit } : place;
}

/** What createFromCli would say to this placement, starting nothing. `nodes` is the graph the run would push. */
export const check = query({
  args: {
    api_token: v.string(),
    place_device: v.string(),
    place_origin: v.optional(v.string()),
    asker: v.optional(v.string()),
    workflow_name: v.string(),
    nodes: v.array(v.object({ type: v.optional(v.string()), agent: v.optional(v.string()) })),
    serves: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ refusal: string } | { project_path: string }> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new Error("Unauthorized");
    const place = await placeNamedRun(ctx, auth.userId, {
      target: args.place_device, asker: args.asker, origin: args.place_origin,
      needs: flowAgents(args.nodes), lineRun: isLineRunSlug(args.workflow_name) || !!args.serves, flow: args.workflow_name, repository: flowRepository(await flowNamed(ctx, auth.userId, args.workflow_name)), now: Date.now(),
    });
    return "refusal" in place ? place : { project_path: place.project_path };
  },
});
