// Whether a machine takes a run placed on it by name (`cast flow run --device`): the one answer createFromCli starts by
// and `cast flow run` asks for before it makes anything, dry run included (ct-117714).
import { v } from "convex/values";
import { verifyApiToken } from "./apiTokens";
import type { Id } from "./_generated/dataModel";
import { query } from "./functions";
import { flowAgents } from "./lib/linePlacement";
import { chooseRunMachine, type RunAsk, type RunChoice } from "./lib/runChoice";
import { placeName } from "./lib/runDevicePlace";
import { unfitFor } from "./lib/runFit";

/** Where a run placed on `target` (one of the caller's machines, or "auto") goes: a machine, a wait for room, or why nowhere (lib/runChoice). */
export const placeNamedRun = (ctx: { db: any }, userId: Id<"users">, o: Omit<RunAsk, "unfit"> & { needs: readonly string[]; flow: string | undefined; now: number }): Promise<RunChoice> =>
  chooseRunMachine(ctx, userId, { ...o, unfit: (device) => unfitFor(device, o) }, o.now);

/** What createFromCli would say to this placement, starting nothing. `nodes` is the graph the run would push. */
export const check = query({
  args: {
    api_token: v.string(),
    place_device: v.string(),
    place_origin: v.optional(v.string()),
    workflow_name: v.string(),
    nodes: v.array(v.object({ type: v.optional(v.string()), agent: v.optional(v.string()) })),
    serves: v.optional(v.boolean()), // sent by every CLI; nothing here reads it since a hold closes a machine to every run
    insist: v.optional(v.boolean()),
    run_on_device: v.optional(v.string()), // the asking machine and the folder it asks from, which a run staying there keeps
    project_path: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ refusal: string } | { waits: string } | { project_path: string; device: string; name: string; note?: string }> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new Error("Unauthorized");
    const place = await placeNamedRun(ctx, auth.userId, {
      target: args.place_device, origin: args.place_origin, asker: args.run_on_device, project_path: args.project_path,
      needs: flowAgents(args.nodes), flow: args.workflow_name, insist: args.insist, now: Date.now(),
    });
    return "device" in place ? { project_path: place.project_path, device: place.device, name: placeName(place.row), ...(place.note ? { note: place.note } : {}) } : place;
  },
});
