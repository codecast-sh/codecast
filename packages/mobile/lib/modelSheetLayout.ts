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
