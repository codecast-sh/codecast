// The model sheet's measures, kept out of the component so they can be tested
// without React Native: the cap on its height, the height it holds while
// arranging and the size of its controls.

/** The strip of backdrop left above the sheet, so a tap can still close it. */
export const SHEET_BACKDROP_STRIP = 56;

/** The shortest the sheet's cap goes, on a window too small to say anything better. */
const SHEET_MIN_CAP = 240;

/**
 * The tallest the sheet may be: the window under the top safe area, less the
 * backdrop strip. A list that fits keeps its natural height under it, a longer
 * one scrolls its rows inside it.
 */
export function modelSheetMaxHeight(windowHeight: number, topInset: number): number {
  return Math.max(SHEET_MIN_CAP, Math.floor(windowHeight - topInset - SHEET_BACKDROP_STRIP));
}

/** The most the profile list above the models takes, a third of the sheet; past it the profiles scroll on their own. */
export function profilesMaxHeight(cap: number): number {
  return Math.floor(cap / 3);
}

/**
 * The height of a profile list longer than its share. An edge between two rows cuts no name, so nothing says the list
 * goes on: the list ends in the middle of a row, or at its own end, whichever is nearest its share. `rows` are its rows
 * top to bottom, `undefined` for one not measured yet; until all are, it takes the share.
 */
export function profilesHeight(share: number, rows: Array<RowBox | undefined>): number {
  const boxes = rows.filter((r) => r !== undefined);
  const last = boxes.at(-1);
  if (!last || boxes.length < rows.length) return share;
  const end = last.y + last.height;
  if (end <= share) return share;
  return [...boxes.map((r) => r.y + r.height / 2), end].reduce((best, y) => Math.abs(y - share) < Math.abs(best - share) ? y : best);
}

/** The side of each control (Apple asks for 44 points); the controls sit side by side with no hit slop, so no two overlap. */
export const MODEL_CONTROL_SIZE = 44;

/**
 * The height the sheet holds while arranging. The pencil sits at the top of a
 * bottom-anchored sheet, so any change of height moves it under the finger: a
 * long description going makes a row shorter, the controls under a name make
 * it taller. The height measured when the pencil is pressed is kept exactly,
 * and what does not fit scrolls.
 */
export function heldSheetHeight(arranging: boolean, measured: number | null): number | undefined {
  return arranging && measured ? measured : undefined;
}

/** Where a row sits in the scrolled list. */
export interface RowBox { y: number; height: number }

/** The offset the list can really be at: never above its top, never past its end. */
export function clampScroll(offset: number, content: number, viewport: number): number {
  return Math.max(0, Math.min(offset, content - viewport));
}

/**
 * The row to hold still while the rows change height: the first one whose top
 * is in view, with how far below the top edge it sits (negative when only a
 * row cut by the edge is left). None at the top of the list, which stays there.
 */
export function keepPlaceAnchor(keys: string[], rows: ReadonlyMap<string, RowBox>, offset: number): { key: string; above: number } | null {
  if (offset <= 0) return null;
  const drawn = keys.filter((k) => rows.has(k));
  const key = drawn.find((k) => rows.get(k)!.y >= offset) ?? drawn.at(-1);
  return key === undefined ? null : { key, above: rows.get(key)!.y - offset };
}

/** Whether rows lie under the list's lower edge (a point of slack, so the end counts as the end). */
export function hasMoreBelow(offset: number, content: number, viewport: number): boolean {
  return viewport > 0 && offset + viewport < content - 1;
}

/** The depth of the fade over the list's lower edge: most of a row, so a row's name is cut by it and says the list goes on. */
export const LIST_FADE_HEIGHT = 36;

/**
 * How far a model's name and hint grow with the phone's text size (the sheet's
 * other text holds to CHROME_FONT_CAP). Free, a row at the largest accessibility
 * size is 180 to 290 points tall and one model fills the list; at this cap three
 * fit on the smallest phone and the names still grow by more than half.
 */
export const MODEL_FONT_CAP = 1.6;
