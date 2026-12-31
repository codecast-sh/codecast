// What a person decides about the held list of their shared data folders
// (lib/dataSyncHold.ts), and how they hear that a version took another's place.
// Nothing on the list is carried out but by decideHeld, entry by entry.
import { ConvexError, v } from "convex/values";
import { DATA_SYNC_PAGE } from "@codecast/shared/contracts/dataSync";
import { mutation } from "./functions";
import type { Id } from "./_generated/dataModel";
import { requireMover, requireReason } from "./lib/dataSyncCaller";
import { holdOf, isNewRow, keepReplaced, settleHeld } from "./lib/dataSyncHold";
import { machineName, namesOf, tellPerson } from "./lib/dataSyncNotice";
import { fileAt, foldersOf, openLedger } from "./lib/dataSyncWrite";

/** "done": the shared folder has what was asked for. Else why it was left as it was. */
export interface Decided { id: Id<"data_sync_held">; folder: string; rel: string; done: boolean; why?: string; replaced: boolean }

/**
 * Carries out what somebody picked. "held" makes the entry's version the shared
 * one, or deletes the file for a deletion. "shared" keeps the shared version,
 * and sends it to the machine the entry came from. Entries nobody named stay as
 * they are, others of the same file included. A shared version that loses its
 * place is kept on the list first, so each pick can be taken back by another.
 *
 * Refused while the hold is on: then nothing on the list may reach a machine.
 */
export const decideHeld = mutation({
  args: { api_token: v.optional(v.string()), ids: v.array(v.id("data_sync_held")), take: v.union(v.literal("held"), v.literal("shared")), reason: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ decided: Decided[] }> => {
    const caller = await requireMover(ctx, args.api_token);
    const { userId } = caller;
    const reason = requireReason(caller, args.reason, "Say why these entries are decided");
    if (args.ids.length > DATA_SYNC_PAGE) throw new ConvexError(`At most ${DATA_SYNC_PAGE} entries at once`);
    const folders = await foldersOf(ctx, userId);
    if ((await holdOf(ctx, userId, folders)).on) throw new ConvexError("The shared folders are on hold, so nothing on the held list can be passed on. Reading it and getting files back works now; entries are picked once the hold is off");
    const entries: any[] = [];
    for (const id of new Set(args.ids)) {
      const h: any = await ctx.db.get(id);
      if (!h || h.user_id !== userId) throw new ConvexError("There is no such entry on your held list");
      if (entries.some((e) => e.folder === h.folder && e.rel === h.rel)) throw new ConvexError(`Two of these entries are of the same file, ${h.rel}: pick one`);
      entries.push(h);
    }
    const ledger = await openLedger(ctx, userId, folders);
    const decided: Decided[] = [];
    const now = Date.now();
    for (const h of entries) {
      const folder = ledger.folder(h.folder);
      const prev = await fileAt(ctx, userId, h.folder, h.rel);
      const live = prev && !prev.deleted ? prev : null;
      const left = (why: string) => decided.push({ id: h._id, folder: h.folder, rel: h.rel, done: false, why, replaced: false });
      if (h.kind !== "replaced" && h.lapsed_at !== undefined) { left(h.decided_as ? "decided already" : "the file came back on that machine"); continue; }
      if (args.take === "shared" && h.kind === "replaced") { left("it waits for nothing"); continue; }
      const deletes = args.take === "held" && h.kind === "deleted";
      if (deletes && live && live.sha256 !== h.sha256) { left("the shared file is another version than the one deleted there"); continue; }
      if (args.take === "held" && !deletes && !h.storage_id) { left("its bytes are no longer stored"); continue; }

      await ctx.db.patch(h._id, { decided_as: args.take, decided_at: now, decided_from: caller.boundDeviceId, decided_reason: reason, ...(h.kind === "replaced" ? {} : { lapsed_at: now }) });
      const onHold = await settleHeld(ctx, userId, h.folder, h.rel, null, now);
      const next = args.take === "shared" ? live
        : deletes ? live && { sha256: live.sha256, size: 0, mtime: now, deleted: true }
        : live?.sha256 === h.sha256 ? null
        : { sha256: h.sha256, size: h.size, mtime: h.mtime, deleted: false, storage_id: h.storage_id };
      const replaced = !!next && !!live && args.take === "held";
      if (replaced) ledger.count(folder, await keepReplaced(ctx, live, now));
      // The writer is left out: every machine is to take this, the one it came from as well.
      if (next) await ledger.write(folder, h.rel, prev, { ...next, device_id: undefined }, { isNew: args.take === "shared" && isNewRow(live), onHold });
      else if (prev && !!prev.on_hold !== onHold) await ctx.db.patch(prev._id, { on_hold: onHold || undefined });
      decided.push({ id: h._id, folder: h.folder, rel: h.rel, done: true, replaced });
    }
    await ledger.close();
    const replaced = decided.filter((d) => d.replaced).map((d) => d.rel);
    if (replaced.length) {
      await tellPerson(ctx, userId, caller.boundDeviceId ?? entries[0].device_id, `Held entries were applied to your shared folders: ${reason ?? "picked in the browser"}. The versions they replaced are kept on the held list: ${namesOf(replaced)}.`);
    }
    return { decided };
  },
});

/** A machine says it has compared its files after a hold, with what that changed on it and what of its own is still on the list. */
export const caughtUp = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.optional(v.string()), replaced: v.number(), removed: v.number(), held: v.number() },
  handler: async (ctx, args): Promise<null> => {
    const { userId } = await requireMover(ctx, args.api_token);
    const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;
    const news = [
      args.replaced ? `${files(args.replaced)} there got the shared version, and the ones from there are set aside on it.` : null,
      args.removed ? `${files(args.removed)} deleted elsewhere went, with a copy set aside.` : null,
      args.held ? `${args.held} of its own changes and deletions wait on the held list.` : null,
    ].filter(Boolean);
    if (news.length) await tellPerson(ctx, userId, args.device_id, `${await machineName(ctx, userId, args.device_id)} caught up with your shared folders. ${news.join(" ")}`);
    return null;
  },
});
