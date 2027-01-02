import { drawnContent, shownContent } from '@codecast/web/components/conversation/classify';
import { hideMarkerPoints } from '@codecast/web/lib/imageNotes';
import { stripPastedContent } from '@codecast/shared/contracts';

type Row = Parameters<typeof drawnContent>[0];

// A transcript row's message as the list shows it, cached per message so a
// screen render hands each bubble the same object and the bubble's memo holds.
// `passLines`: a working note alone stands behind its gray line (PassLine), so
// it reads without its tags. Where no such line is drawn the message draws it.
const caches = [new WeakMap<Row, Row>(), new WeakMap<Row, Row>()];
export function displayMessage<T extends Row>(item: T, passLines = true): T {
  if (!item.content) return item;
  const cache = caches[+passLines];
  let out = cache.get(item) as T | undefined;
  if (!out) {
    out = { ...item, content: hideMarkerPoints(stripPastedContent((passLines ? drawnContent : shownContent)(item) ?? '')) };
    cache.set(item, out);
  }
  return out;
}
