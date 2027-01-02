// Whether a machine takes a run placed on it by name (`cast flow run --device`): the one answer createFromCli starts by
// and `cast flow run` asks for before it makes anything, dry run included (ct-117714).
import { recordsRefusal } from "./lib/recordsMachine";
import { v } from "convex/values";
import { agentDisplayName, deviceDisplayName, machineHoldRow, normalizeGitOrigin, isRecordsReservation } from "@codecast/shared/contracts";
import { verifyApiToken } from "./apiTokens";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query } from "./functions";
import { recordedRepoForFolder } from "./lib/checkoutRepository";
import { holdsFlow } from "./lib/flowOwner";
import { flowRepository } from "./lib/flowRoute";
import { ANY_MACHINE, placeAnywhere, type AnyPlace } from "./lib/anyMachine";
import { checkoutOriginOf, flowNeeds, missingAgentOn, takesNoRounds } from "./lib/linePlacement";
import { getAuthUserId } from "@convex-dev/auth/server";
import { isDeviceOnline } from "./ccAccountsShared";
import { personNameFor } from "./lib/personNaming";
import { PUSH_NEED, cannotPush, pushAccess } from "./lib/pushAccess";
import { placeName, placeRunOnDevice, type DevicePlace } from "./lib/runDevicePlace";
import { ownsRun } from "./workflow_runs";
import { isLineRunSlug } from "./workflows";

type RunNeeds = { needs: readonly string[]; lineRun: boolean; flow: string | undefined; /** The repository its flow belongs to (flowRoute.flowRepository). */ repository?: string; now: number };

/** The person's other machines a refused run could go to: online, not kept for their records, with a checkout of the repository, and `fit`. */
async function othersThat(ctx: { db: any }, userId: Id<"users">, o: { origin?: string | null; now: number }, fit: (device: any) => boolean): Promise<string> {
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  return devices.filter((d) => fit(d) && isDeviceOnline(d, o.now) && !isRecordsReservation(d)
    && (!o.origin || !("refusal" in placeRunOnDevice({ devices, target: d.device_id, origin: o.origin, now: o.now })))).map(placeName).join(", ");
}

/**
 * Why `device`, where the run would go, takes no run whose flow has a check round, or null: its owner set it to none.
 * Waiting there would be waiting for a place that never comes, so the run is refused as it starts, with the machines
 * that do take one. A machine of the line's pool is asked as the pool is read (linePlacement slotsFor).
 */
export async function roundRefusal(ctx: { db: any }, userId: Id<"users">, device: any, o: { needs: readonly string[]; origin?: string; now: number }): Promise<string | null> {
  if (!takesNoRounds(device, o.needs)) return null;
  const takes = await othersThat(ctx, userId, o, (d) => (d.settings?.change_checks_per_machine ?? 0) > 0 && !cannotPush(d, o.needs, o.origin));
  return `${placeName(device)} is set to take no change runs (change_checks.per_machine is 0 there). ${takes ? `Machines that take them: ${takes}; name one with --device` : "None of your machines that are online takes them now"}`;
}

/** Why `device` takes no run that lands a branch of `origin`, or null: the repository refuses its pushes (lib/pushAccess). */
export async function pushRefusal(ctx: { db: any }, userId: Id<"users">, device: any, o: { needs: readonly string[]; origin?: string | null; now: number }): Promise<string | null> {
  if (!cannotPush(device, o.needs, o.origin)) return null;
  const can = await othersThat(ctx, userId, o, (d) => pushAccess(d, o.origin) === true && !takesNoRounds(d, o.needs));
  return `${placeName(device)} cannot push to ${normalizeGitOrigin(o.origin!)}, so it could never land the change. ${can ? `Machines that can: ${can}; name one with --device` : "None of your machines that are online is known to be able to"}. If it was given access just now, it asks again within the hour`;
}

/** Refuse a start on the asking machine before writes, when that machine takes no rounds or cannot push. A pooled start already checked its destination. */
export async function assertStartsHere(ctx: { db: any }, userId: Id<"users">, device: any, o: { needs: readonly string[]; origin?: string | null; now: number; what: string }): Promise<void> {
  const refusal = device ? (await roundRefusal(ctx, userId, device, { ...o, origin: undefined })) ?? (await pushRefusal(ctx, userId, device, o)) : null;
  if (refusal) throw new Error(`${o.what} did not start: ${refusal}`);
}

/** The person's own flow of that name, which a start that names no row runs: never one of a team they have left. */
export async function flowNamed(ctx: { db: any }, userId: Id<"users">, name: string | undefined): Promise<any> {
  const own: any[] = await ctx.db.query("workflows").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  for (const row of own) if (row.name === name && (await holdsFlow(ctx, userId, row))) return row;
}

/** The flow a start runs: the row it names (the caller's own, or one its workspace's library holds), else their flow of that name. */
export async function flowToStart(ctx: { db: any }, userId: Id<"users">, id: string | undefined, name: string | undefined): Promise<any> {
  if (!id) return await flowNamed(ctx, userId, name);
  const rowId = ctx.db.normalizeId("workflows", id);
  const row = rowId ? await ctx.db.get(rowId) : null;
  if (!row || !(await holdsFlow(ctx, userId, row))) throw new Error("Workflow not found");
  return row;
}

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
export async function placeNamedRun(ctx: { db: any }, userId: Id<"users">, o: RunNeeds & { target: string; asker?: string; project_path?: string; origin?: string; change?: boolean }): Promise<AnyPlace> {
  // No machine is picked for a checkout its flow does not belong to.
  const foreign = o.target === ANY_MACHINE ? unfitFor(null, { ...o, checkout: normalizeGitOrigin(o.origin ?? "") }) : null;
  if (foreign) return { refusal: foreign };
  if (o.target === ANY_MACHINE) return placeAnywhere(ctx, userId, { origin: o.origin, needs: o.needs, tried: o.asker ? [o.asker] : [], change: o.change, now: o.now });
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const place = placeRunOnDevice({ devices, target: o.target, asker: o.asker, project_path: o.project_path, origin: o.origin, now: o.now });
  if ("refusal" in place) return place;
  // A machine reserved for its records takes no new run (lib/recordsMachine), named by --device or by a setting.
  const records = recordsRefusal(machineHoldRow(place.row, devices, "records"));
  if (records) return { refusal: records };
  const checkout = normalizeGitOrigin(o.origin ?? "") ?? (o.repository ? await askedCheckout(ctx, place.row, userId, place.project_path) : null);
  const unfit = unfitFor(place.row, { ...o, checkout, folder: place.project_path }) ?? (await roundRefusal(ctx, userId, place.row, o)) ?? (await pushRefusal(ctx, userId, place.row, o));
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
    /** The flow lands a branch, so its machine must be able to push. */
    lands: v.optional(v.boolean()),
    /** The run stays on the asking machine: only whether that one can push is asked. */
    here: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ refusal: string } | { project_path?: string; push_unknown?: true; waits?: true }> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new Error("Unauthorized");
    const needs = [...flowNeeds(args.nodes), ...(args.lands ? [PUSH_NEED] : [])];
    const unknown = (device: any) => (args.lands && pushAccess(device, args.place_origin) === undefined ? { push_unknown: true as const } : {});
    if (args.here) {
      const device = await ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", auth.userId).eq("device_id", args.place_device)).first();
      const refusal = await pushRefusal(ctx, auth.userId, device, { needs, origin: args.place_origin, now: Date.now() });
      return refusal ? { refusal } : unknown(device);
    }
    const place = await placeNamedRun(ctx, auth.userId, {
      target: args.place_device, asker: args.asker, origin: args.place_origin,
      needs, lineRun: isLineRunSlug(args.workflow_name) || !!args.serves, flow: args.workflow_name, repository: flowRepository(await flowNamed(ctx, auth.userId, args.workflow_name)), now: Date.now(),
    });
    // A change may wait for a machine with room, so this is a yes: its start makes a run that waits.
    if ("waits" in place && place.waits) return { project_path: place.waits.project_path, waits: true };
    return "refusal" in place ? { refusal: place.refusal } : { project_path: place.project_path, ...unknown(place.row) };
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
