// Whether a machine takes a run placed on it by name (`cast flow run --device`): the one answer createFromCli starts by
// and `cast flow run` asks for before it makes anything, dry run included (ct-117714).
import { recordsRefusal } from "./lib/recordsMachine";
import { v } from "convex/values";
import { agentDisplayName, deviceDisplayName, machineHoldRow, normalizeGitOrigin, isRecordsReservation } from "@codecast/shared/contracts";
import { verifyApiToken } from "./apiTokens";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query } from "./functions";
import { recordedRepoForFolder } from "./lib/checkoutRepository";
import { flowRepository } from "./lib/flowRoute";
import { ANY_MACHINE, placeAnywhere } from "./lib/anyMachine";
import { checkoutOriginOf, flowNeeds, missingAgentOn, takesNoRounds } from "./lib/linePlacement";
import { getAuthUserId } from "@convex-dev/auth/server";
import { isDeviceOnline } from "./ccAccountsShared";
import { personNameFor } from "./lib/personNaming";
import { placeName, placeRunOnDevice, type DevicePlace } from "./lib/runDevicePlace";
import { ownsRun } from "./workflow_runs";
import { isLineRunSlug } from "./workflows";

type RunNeeds = { needs: readonly string[]; lineRun: boolean; flow: string | undefined; /** The repository its flow belongs to (flowRoute.flowRepository). */ repository?: string; now: number };

/**
 * Why `device`, where the run would go, takes no run whose flow has a check round, or null: its owner set it to none.
 * Waiting there would be waiting for a place that never comes, so the run is refused as it starts, with the machines
 * that do take one. A machine of the line's pool is asked as the pool is read (linePlacement slotsFor).
 */
export async function roundRefusal(ctx: { db: any }, userId: Id<"users">, device: any, o: { needs: readonly string[]; origin?: string; now: number }): Promise<string | null> {
  if (!takesNoRounds(device, o.needs)) return null;
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const takes = devices.filter((d) => (d.settings?.change_checks_per_machine ?? 0) > 0 && isDeviceOnline(d, o.now) && !isRecordsReservation(d)
    && (!o.origin || !("refusal" in placeRunOnDevice({ devices, target: d.device_id, origin: o.origin, now: o.now }))));
  return `${placeName(device)} is set to take no change runs (change_checks.per_machine is 0 there). ${takes.length ? `Machines that take them: ${takes.map(placeName).join(", ")}; name one with --device` : "None of your machines that are online takes them now"}`;
}

/** Refuse a detached start before writes when its chosen machine takes no rounds. A pooled start already checked its destination. */
export async function assertRoundRoom(ctx: { db: any }, userId: Id<"users">, device: any, o: { needs: readonly string[]; now: number; what: string }): Promise<void> {
  const refusal = device ? await roundRefusal(ctx, userId, device, o) : null;
  if (refusal) throw new Error(`${o.what} did not start: ${refusal}`);
}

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
export async function placeNamedRun(ctx: { db: any }, userId: Id<"users">, o: RunNeeds & { target: string; asker?: string; project_path?: string; origin?: string; change?: boolean }): Promise<DevicePlace> {
  // No machine is picked for a checkout its flow does not belong to.
  const foreign = o.target === ANY_MACHINE ? unfitFor(null, { ...o, checkout: normalizeGitOrigin(o.origin ?? "") }) : null;
  if (foreign) return { refusal: foreign };
  if (o.target === ANY_MACHINE) return placeAnywhere(ctx, userId, { origin: o.origin, needs: o.needs, tried: o.asker ? [o.asker] : [], change: o.change, now: o.now });
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const place = placeRunOnDevice({ devices, target: o.target, asker: o.asker, project_path: o.project_path, origin: o.origin, now: o.now });
  if ("refusal" in place) return place;
  // A machine reserved for its records takes no new run (lib/recordsMachine), named by --device or by a setting.
  const records = recordsRefusal(machineHoldRow(place.row, devices));
  if (records) return { refusal: records };
  const checkout = normalizeGitOrigin(o.origin ?? "") ?? (o.repository ? await askedCheckout(ctx, place.row, userId, place.project_path) : null);
  const unfit = unfitFor(place.row, { ...o, checkout, folder: place.project_path }) ?? (await roundRefusal(ctx, userId, place.row, o));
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
    nodes: v.array(v.object({ type: v.optional(v.string()), agent: v.optional(v.string()), machine_slot: v.optional(v.string()) })),
    serves: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ refusal: string } | { project_path: string }> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new Error("Unauthorized");
    const place = await placeNamedRun(ctx, auth.userId, {
      target: args.place_device, asker: args.asker, origin: args.place_origin,
      needs: flowNeeds(args.nodes), lineRun: isLineRunSlug(args.workflow_name) || !!args.serves, flow: args.workflow_name, repository: flowRepository(await flowNamed(ctx, auth.userId, args.workflow_name)), now: Date.now(),
    });
    return "refusal" in place ? place : { project_path: place.project_path };
  },
});

/** Who put a run first in its machine's line, as its page and its runner say it. */
export async function roundFirstOf(ctx: { db: any }, run: Pick<Doc<"workflow_runs">, "round_first">): Promise<{ at: number; by: string } | null> {
  const first = run.round_first;
  if (!first) return null;
  const user = await ctx.db.get(first.by);
  const said = user ? personNameFor(user, { userId: first.by }) : null;
  return { at: first.at, by: said && !said.includes("@") ? said : "its owner" }; // the page may be open to people who may not read the address
}

/** Puts a run ahead of every other in its machine's line for a check round. That orders the changes of others, so it is
 *  a person's act: a signed-in person's request, never a token's, which any session, script or bot of theirs may hold. */
export const putFirst = mutation({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    const user = userId ? await ctx.db.get(userId) : null;
    if (!userId || !user || user.is_bot) throw new Error("Only a person signed in to codecast puts a run first");
    const run = await ctx.db.get(args.run_id);
    if (!run || !(await ownsRun(ctx, userId, run))) throw new Error("Run not found among yours: only a run's owner puts it first");
    if (run.status === "completed" || run.status === "failed") throw new Error(`The run already ended (${run.status})`);
    const round_first = { at: Date.now(), by: userId };
    await ctx.db.patch(run._id, { round_first });
    return { run_id: run._id, by: (await roundFirstOf(ctx, { round_first }))!.by, current_node_id: run.current_node_id ?? null };
  },
});
