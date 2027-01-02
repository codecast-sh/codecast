// The words a stage and a now read as wherever one is drawn (docs/architecture/changes.md CH2, CH3): the page, a hover
// card, the phone, a public link. English source strings; whoever draws one translates it first. Pure.
import type { StageState } from "./lifecycle";

/** What a stage that is not the now, and has no line of its own, reads. */
export const STAGE_STANDS: Partial<Record<StageState, string>> = { done: "Passed", skipped: "Not on its path", idle: "Not reached", unknown: "Not known" };

/** A word or a line that starts a line of its own. */
export const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
