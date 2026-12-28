// What the rows drawn by components/conversation/blocks/quietRow.tsx share.
import type { MouseEvent } from "react";

/** Stops a press on something with its own job (a pill, a link) from opening the row. */
export const ownPress = { onClick: (e: MouseEvent) => e.stopPropagation() };

/** The row's text: its parts run on as one line and wrap across the row's whole width. */
export const QUIET_LINE = "min-w-0 flex-1 break-words [&>*+*]:ml-2";

/** Who or what the row is from: the line's one strong word, cut when it would take the line. */
export const QUIET_FROM = "inline-block max-w-[min(100%,20rem)] truncate align-bottom font-medium text-sol-text";

/** The sender's pill as that name: no fill, no icon beside the row's own, no second control. */
export const QUIET_PILL = `${QUIET_FROM} [&_.entity-ref]:!bg-transparent [&_.entity-ref]:!px-0 [&_.entity-ref]:!font-medium [&_.entity-ref]:!text-sol-text [&_.entity-ref__icon]:hidden [&_.entity-ref__expand]:hidden`;

/** An object named inside the summary: its name in the sentence's own ink, without the pill's fill or its second control. */
export const QUIET_NAME = "[&_.entity-ref]:!bg-transparent [&_.entity-ref]:!px-0 [&_.entity-ref]:!text-inherit [&_.entity-ref__expand]:hidden";
