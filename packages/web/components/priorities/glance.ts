// The shared constants of /priorities' glance components (HelpingOn,
// PrioritySections, PriorityBlock), kept out of the
// component files so each exports only components (Fast Refresh boundaries).

/** The keyboard focus's mark: an outline that reads on a grayscale screen. The style is an arbitrary property, not `outline`: cn's tailwind-merge drops `outline` beside `outline-2`, leaving no outline style (and Tailwind 3 has no `outline-solid`). */
export const KB_FOCUS = "rounded [outline-style:solid] outline-2 outline-offset-2 outline-sol-text-muted";

/** The lines the Helping on strip shows until "+n more" is pressed. */
export const HELPING_SHOWN = 5;
