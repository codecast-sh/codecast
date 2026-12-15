// The shared constants of /priorities' glance components (HelpingOn,
// PrioritySections, PriorityBlock), kept out of the
// component files so each exports only components (Fast Refresh boundaries).

/** The keyboard focus's mark: an outline that reads on a grayscale screen. The style is an arbitrary property, not `outline`: cn's tailwind-merge drops `outline` beside `outline-2`, leaving no outline style (and Tailwind 3 has no `outline-solid`). */
export const KB_FOCUS = "rounded [outline-style:solid] outline-2 outline-offset-2 outline-sol-text-muted";

/** The session open on the stage: the sidebar's own light for its open row (modernSessionCard.css), a cyan tint and hairline. */
export const ON_STAGE = "bg-sol-cyan/10 [box-shadow:inset_0_0_0_1px_color-mix(in_srgb,var(--sol-cyan)_55%,transparent)] hover:bg-sol-cyan/15";

/** The lines the Helping on strip shows until "+n more" is pressed. */
export const HELPING_SHOWN = 5;
