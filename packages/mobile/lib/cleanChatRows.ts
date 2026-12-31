import { cleanKeepsSystemRow, type CleanRow } from '@codecast/web/lib/cleanThread';
import { FOLD_KEPT_USER_KINDS } from '@codecast/web/components/conversation/classify';
import type { UserMessageKind } from '@codecast/web/components/conversation/types';
import { hideMarkerPoints } from '@codecast/web/lib/imageNotes';

type RowMessage = { _id: string; role: string; content?: string; subtype?: string };

// Cached per row, so a screen render hands each bubble the same object and its memo holds.
const cache = new WeakMap<CleanRow, RowMessage>();

/**
 * What a clean chat draws of a transcript row (rows from web's
 * buildCleanThread): the person's own message as it is, an agent's row as its
 * said words and the cards for the person, and null for everything else.
 */
export function cleanChatMessage<M extends RowMessage>(item: M, rows: ReadonlyMap<string, CleanRow>, kind: UserMessageKind['kind'] | undefined): M | null {
  if (item.role === 'user') return FOLD_KEPT_USER_KINDS.has(kind ?? 'normal') ? item : null;
  if (item.role !== 'assistant') return cleanKeepsSystemRow(item.content, item.subtype) ? item : null;
  const row = rows.get(item._id);
  if (!row) return null;
  let out = cache.get(row) as M | undefined;
  if (!out) {
    out = { ...item, content: hideMarkerPoints(row.text), tool_calls: row.tools, thinking: undefined };
    cache.set(row, out);
  }
  return out;
}
