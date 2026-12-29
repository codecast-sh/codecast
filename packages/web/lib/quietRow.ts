// What the rows drawn by components/conversation/blocks/quietRow.tsx share.
import type { MouseEvent } from "react";

/** Stops a press on something with its own job (a pill, a link) from opening the row. */
export const ownPress = { onClick: (e: MouseEvent) => e.stopPropagation() };

/** The summary, whole, in the text's own ink: it ends with what the agent is asked to do, so a cut would hide that. */
export const QUIET_SUMMARY = "min-w-0 flex-1 break-words text-sol-text";

/** The sender or trigger's pill in the line's own ink: its name, without the pill's fill or its second control. */
export const QUIET_PILL = "min-w-0 max-w-[30%] shrink-0 truncate [&_.entity-ref]:!bg-transparent [&_.entity-ref]:!px-0 [&_.entity-ref]:!font-medium [&_.entity-ref]:!text-sol-text-muted [&_.entity-ref__expand]:hidden";

/** An object named inside the summary: its name in the sentence's own ink, without the pill's fill or its second control. */
export const QUIET_NAME = "[&_.entity-ref]:!bg-transparent [&_.entity-ref]:!px-0 [&_.entity-ref]:!text-sol-text [&_.entity-ref__expand]:hidden";
