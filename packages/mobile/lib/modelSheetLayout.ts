// The model sheet's measures, kept out of the component so they can be tested
// without React Native: the cap on its height, the size of its controls and
// the room its scrolling rows keep.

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

/** The side of each control (Apple asks for 44 points); the controls sit side by side with no hit slop, so no two overlap. */
export const MODEL_CONTROL_SIZE = 44;

/** What the scrolling rows keep when large text makes the fixed parts tall: two rows still show. */
export const MODEL_ROWS_MIN_HEIGHT = 96;

/**
 * The height the sheet holds while arranging. The pencil sits at the top of a
 * bottom-anchored sheet, so a sheet that shrinks (the descriptions go) moves
 * it down under the finger. The height measured when the pencil is pressed is
 * the least the sheet keeps until arranging ends; it may grow (the hidden list
 * opens) and never shrinks below it.
 */
export function heldSheetHeight(arranging: boolean, measured: number | null): number | undefined {
  return arranging && measured ? measured : undefined;
}
