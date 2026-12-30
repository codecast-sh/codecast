// Stored moment text nothing reads any more: a body or transcript a newer one replaced, one handed back after its claim
// was settled, and what a refusal or the end of a source's keep lets go. It is deleted from the replays bucket, or, while
// the switch below is off, stays there and stays named on its row: the text the row named last (dropped_key), which an
// opt-out still deletes, and the copies replaced before it (aside_keys).
import type { Doc, Id } from "../_generated/dataModel";
import { deleteHeldObjects } from "./replayWrites";

/** Off: records are being kept, so no copy is deleted, whatever a source is set to. Turning it on needs @infra's word (decided Dec 28, 2026). An object, so tests can cover both. */
export const textDeletion = { on: false };

/** Why a source may not be set to let its text go once reviewed: while deletion is off the setting would promise what does not happen. */
export const retentionProblem = (config: { moment_retention?: string } | undefined): string | null =>
  config?.moment_retention === "review" && !textDeletion.on ? "moment-retention review is not available now: codecast is keeping records and deletes no stored text. Use 30d or keep." : null;

type TextRow = { body_key?: string; transcript_key?: string; dropped_key?: string; aside_keys?: string[] };

/**
 * What goes with a row deleted for a person who opted out: the text it names, and the one it named when that was let go
 * (a refusal, the end of a keep). Copies a newer one replaced go with it only where deletion is on; `left` counts the rest.
 */
export function rowText(row: TextRow): { keys: (string | undefined)[]; left: number } {
  const aside = row.aside_keys ?? [];
  return { keys: [row.body_key, row.transcript_key, row.dropped_key, ...(textDeletion.on ? aside : [])], left: textDeletion.on ? 0 : aside.length };
}

/** Whether a row still names stored text, so deleting the row would leave an object nothing finds. */
export const namesText = (row: TextRow): boolean => !!(row.body_key || row.transcript_key || row.dropped_key || row.aside_keys?.length);

/**
 * Let go of `replaced`, copies the row no longer names, and of `last`, the one it named until now with none in its place.
 * Call it once the row is patched: the key the row names now is never let go, since the same text stored again has the
 * same key. A row that is gone has no list: its copies are deleted, or stay unnamed while deletion is off.
 */
export async function letGo(ctx: any, id: Id<"moments"> | Id<"agent_reviews">, replaced: ReadonlyArray<string | undefined>, last?: string): Promise<void> {
  const row: TextRow | null = await ctx.db.get(id);
  const current = row?.body_key ?? row?.transcript_key;
  const dropped = last ?? (current ? undefined : row?.dropped_key);
  const aside = [...new Set([...(row?.aside_keys ?? []), row?.dropped_key, ...replaced])].filter((k): k is string => !!k && k !== current && k !== dropped);
  if (textDeletion.on) await deleteHeldObjects(ctx, [...aside, dropped]);
  if (!row) return;
  const next = textDeletion.on ? {} : { dropped_key: dropped, aside_keys: aside.length ? aside : undefined };
  if (next.dropped_key !== row.dropped_key || next.aside_keys?.join() !== row.aside_keys?.join()) await ctx.db.patch(id, { dropped_key: next.dropped_key, aside_keys: next.aside_keys });
}

/** A moment's stored text let go (lib/momentText.ts), and nothing reads it from here on; its row stays, with what was found on it. */
export async function dropMomentText(ctx: any, momentId: Id<"moments">): Promise<void> {
  const moment: Doc<"moments"> | null = await ctx.db.get(momentId);
  if (!moment) return;
  if (moment.body_key) await ctx.db.patch(moment._id, { body_key: undefined, body_expires_at: undefined });
  await letGo(ctx, moment._id, [], moment.body_key);
}
