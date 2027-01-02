// How large a design card draws its pictures (contracts/designCard): as large as the width allows, but never so large that
// a version or its answer falls below the screen. A press on a picture opens it full size, so the card's job is to show
// the choice whole. The web and the phone measure their own screen and ask here.

/** No picture shrinks under this height to fit. */
const MIN_PICTURE = 160;
/** A pane with less room than that scrolls whatever the size, so its pictures are drawn large enough to judge. */
export const SCROLLED_PICTURE = 320;
/** A phone's screen is not drawn wider than a large phone. */
const MAX_TALL_WIDTH = 430;
/** Side by side is how versions compare, so another row has to draw them this much larger. */
const WORTH_A_ROW = 1.3;

export type DesignSpace = {
  /** Each picture's width over its height. */
  ratios: readonly number[];
  /** The room for the pictures and what stands under each. */
  width: number;
  height: number;
  gap: number;
  /** What stands under each row of pictures: the pick buttons. */
  under: number;
  /** What else stands below the answers of a row before the next one starts: a version's further pictures. */
  between?: number;
  /** Cells of one width (versions side by side), rather than pictures of one height in a line (one design's screens). */
  even: boolean;
  /** An answer button needs this much to read. */
  minCell?: number;
};

/** The rows that draw the pictures largest: how many stand side by side, and the height none goes over. */
export const designLayout = (space: DesignSpace): { columns: number; picture: number } => largest(space, false) ?? largest(space, true)!;

/** The largest arrangement that fits the height, or, where the pane `scrolls` anyway, the largest that is readable. */
function largest({ ratios, width, height, gap, under, between = 0, even, minCell = 0 }: DesignSpace, scrolls: boolean) {
  const n = ratios.length, widest = Math.max(...ratios);
  let best = { columns: 1, picture: 0 };
  for (let rows = 1; rows <= n; rows++) {
    const columns = Math.ceil(n / rows);
    const cell = (width - (columns - 1) * gap) / columns;
    if (even && columns > 1 && cell < minCell) continue;
    const lines = Array.from({ length: rows }, (_, r) => ratios.slice(r * columns, (r + 1) * columns)).filter((l) => l.length);
    const byWidth = even ? cell / widest : Math.min(...lines.map((l) => (width - (l.length - 1) * gap) / l.reduce((a, b) => a + b, 0)));
    const byHeight = (height - (rows - 1) * (gap + between)) / rows - under;
    if (!scrolls && byHeight < MIN_PICTURE) break;
    const picture = Math.min(byWidth, scrolls ? SCROLLED_PICTURE : byHeight, ...(widest < 0.83 ? [MAX_TALL_WIDTH / widest] : []));
    if (picture > best.picture * WORTH_A_ROW) best = { columns, picture };
  }
  return best.picture ? { columns: best.columns, picture: Math.floor(best.picture) } : null;
}

/** How much of the width one of several pictures takes where they swipe, so the next one shows at the edge: a version's,
 *  and one design's screen, whose next screen matters less. */
export const SWIPE = { versions: 0.78, one: 0.86 } as const;
/** A phone's screen beside a wide one is drawn at least this wide. */
const READABLE = 200;

/** The height no picture goes over where they swipe one at a time. Each is also held to `width`, so a tall screen is not
 *  shrunk to the height of a wide one before it. */
export function swipePicture({ ratios, width, height, under }: Pick<DesignSpace, "ratios" | "width" | "height" | "under">): number {
  const room = height - under, fits = room < MIN_PICTURE ? SCROLLED_PICTURE : room;
  return Math.floor(Math.min(fits, Math.max(width / Math.max(...ratios), READABLE / Math.min(...ratios))));
}
