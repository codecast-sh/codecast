// Telling a person what happened to their shared data folders without them.
import type { Id } from "../_generated/dataModel";
import { emitNotification } from "../notificationRouter";
import { ownDevice } from "./ownDevice";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The first names of a list, and how many more there are. */
export const namesOf = (rels: string[]): string => rels.slice(0, 3).join(", ") + (rels.length > 3 ? ` and ${rels.length - 3} more` : "");

export const machineName = async (ctx: any, userId: Id<"users">, deviceId: string | undefined): Promise<string> =>
  (deviceId && (await ownDevice(ctx, userId, deviceId))?.label) || "One of your machines";

/** One line in the person's notifications. It opens the machine it is about. */
export async function tellPerson(ctx: any, userId: Id<"users">, deviceId: string | undefined, message: string): Promise<void> {
  await emitNotification(ctx, { event_type: "shared_folders", actor_name: "Shared folders", entity_type: "machine", entity_id: deviceId ?? "", direct_recipient_id: userId, message });
}

/** A machine's change took the place of versions from before the hold was switched off. Said once a day: every one is on the held list. */
export async function tellReplaced(ctx: any, userId: Id<"users">, folders: any[], deviceId: string | undefined, rels: string[], now: number): Promise<void> {
  if (!rels.length || folders.some((f) => f.replaced_told_at !== undefined && now - f.replaced_told_at < DAY_MS)) return;
  await ctx.db.patch(folders[0]._id, { replaced_told_at: now });
  await tellPerson(ctx, userId, deviceId, `${await machineName(ctx, userId, deviceId)} changed shared files from before the hold ended. The earlier versions are kept on the held list: ${namesOf(rels)}.`);
}
