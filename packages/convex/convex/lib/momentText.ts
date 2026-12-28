// Stored moment text nothing reads any more: a body or transcript a newer one replaced, one handed back after its claim
// was settled, and what a refusal or the end of a source's keep lets go. It is deleted from the replays bucket, or, while
// the switch below is off, stays there and stays named on its row (aside_keys), so a later refusal still finds it.
import type { Id } from "../_generated/dataModel";
import { deleteHeldObjects } from "./replayWrites";

/** Off: records are being kept, so no copy is deleted, whatever a source is set to. Turning it on needs @infra's word (decided Dec 28, 2026). An object, so tests can cover both. */
export const textDeletion = { on: false };

/** Why a source may not be set to let its text go once reviewed: while deletion is off the setting would promise what does not happen. */
export const retentionProblem = (config: { moment_retention?: string } | undefined): string | null =>
  config?.moment_retention === "review" && !textDeletion.on ? "moment-retention review is not available now: codecast is keeping records and deletes no stored text. Use 30d or keep." : null;

/** The copies set aside on a row, where they may be deleted. */
export const deletableAside = (row: { aside_keys?: string[] }): string[] => (textDeletion.on ? row.aside_keys ?? [] : []);

/**
 * Let go of `keys`, copies of the moment's or review's text its row no longer names, with those set aside on it earlier.
 * Call it once the row is patched: the key the row names now is never let go, since the same text stored again has the
 * same key. A row that is gone has no list: its copies are deleted, or stay unnamed while deletion is off.
 */
export async function letGo(ctx: any, id: Id<"moments"> | Id<"agent_reviews">, keys: ReadonlyArray<string | undefined>): Promise<void> {
  const row = await ctx.db.get(id);
  const current = row?.body_key ?? row?.transcript_key;
  const before: string[] = row?.aside_keys ?? [];
  const gone = [...new Set([...before, ...keys])].filter((k): k is string => !!k && k !== current);
  if (textDeletion.on) await deleteHeldObjects(ctx, gone);
  const aside = textDeletion.on ? [] : gone;
  if (row && (aside.length !== before.length || aside.some((k, i) => k !== before[i]))) await ctx.db.patch(id, { aside_keys: aside.length ? aside : undefined });
}
