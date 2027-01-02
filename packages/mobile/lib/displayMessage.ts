import { drawnContent } from '@codecast/web/components/conversation/classify';
import { hideMarkerPoints } from '@codecast/web/lib/imageNotes';
import { stripPastedContent } from '@codecast/shared/contracts';

type Row = Parameters<typeof drawnContent>[0];

// A transcript row's message as the list shows it, cached per message so a
// screen render hands each bubble the same object and the bubble's memo holds.
const cache = new WeakMap<Row, Row>();
export function displayMessage<T extends Row>(item: T): T {
  if (!item.content) return item;
  let out = cache.get(item) as T | undefined;
  if (!out) {
    out = { ...item, content: hideMarkerPoints(stripPastedContent(drawnContent(item) ?? '')) };
    cache.set(item, out);
  }
  return out;
}
