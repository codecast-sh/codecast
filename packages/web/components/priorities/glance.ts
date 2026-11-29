// The shared constants of /priorities' glance components (HelpingOn,
// PrioritySections, FoldToggle, StateCounts, PriorityBlock), kept out of the
// component files so each exports only components (Fast Refresh boundaries).

/** The keyboard focus's mark: an outline that reads on a grayscale screen. The style is an arbitrary property, not `outline`: cn's tailwind-merge drops `outline` beside `outline-2`, leaving no outline style (and Tailwind 3 has no `outline-solid`). */
export const KB_FOCUS = "rounded [outline-style:solid] outline-2 outline-offset-2 outline-sol-text-muted";

/** A target at least 44px square under a coarse pointer, its content centred, compact on a mouse: a real box, so adjacent targets on a heading line never overlap (a TOUCH_AREA overhang would). */
export const COARSE_TARGET = "[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:justify-center";

/** The lines the Helping on strip shows until "+n more" is pressed. */
export const HELPING_SHOWN = 5;
