// Answering Claude Code's plan menu ("Ready to code?" after ExitPlanMode) by what
// each line says, not by its number. The number of a line depends on the
// version and on settings: a menu that offers to clear context has the start
// lines at 1 to 3 and the change request at 4, one that does not has them at
// 1 and 2 and the change request at 3 (Claude Code 2.1.358 draws that one). The
// plan card has always sent the numbers of the first shape ("1" clear context,
// "3" keep context, "4" request changes), so on the second a keep-context press
// asked Claude for changes instead of starting.
//
// The clients keep sending those payloads, because older apps and daemons stay
// in use. This reads the intent out of the payload, finds the line of the menu
// on the screen that says it, and presses that line's own number.
import { isAskUserQuestionMenu, type InteractivePrompt } from "./interactivePrompt.js";
import { pollMenuSteps, type PollMessage } from "./pollMessage.js";

export type PlanIntent = "clear" | "keep" | "changes";

// Lines by their words. Claude Code builds them from one place, so these are
// the whole set seen from 2.1.327 to 2.1.358: "Yes, clear context (N% used) and
// auto-accept edits" (or "... and use auto mode", "... and bypass permissions"),
// "Yes, auto-accept edits", "Yes, manually approve edits", "No, refine with
// Ultraplan in a cloud session", and last the line that takes words, "No, keep
// planning" with the placeholder "Tell Claude what to change" (the label
// itself from 2.1.346 on, with the hint "shift+tab to approve with this feedback"
// below it).
const CLEAR_LINE = /^yes,\s+clear context\b/i;
const KEEP_LINE = /^yes,\s+manually approve edits\b/i;
const CHANGES_LINE = /^tell claude what to change\b/i;
// The older label of that line. The dialog that confirms stopping an ultraplan
// session has a "No, keep planning" of its own, so this wording counts only on
// a menu that has another plan line beside it.
const KEEP_PLANNING_LINE = /^no,\s+keep planning\b/i;
// Start lines that mean neither of the above. Never pressed, but they show a
// menu is the plan menu when a client sent only keys.
const OTHER_START_LINE = /^yes,\s+(?:auto-accept edits|resume auto mode|and (?:use auto mode|bypass permissions))\b/i;
const ULTRAPLAN_LINE = /^no,\s+refine with ultraplan\b/i;


// What each button of the card says it does, as it sends it today (web
// interactiveBlocks and the phone's plan card share these words).
const DISPLAY_INTENT: Record<string, PlanIntent> = {
  "start (clear context)": "clear",
  "start (keep context)": "keep",
  "requested changes": "changes",
};
// The numbers of the first shape, for a payload with no words of its own.
const KEY_INTENT: Record<string, PlanIntent> = { "1": "clear", "3": "keep", "4": "changes" };

const words = (label: string) => label.trim().replace(/\s+/g, " ");

const isStart = (label: string) => CLEAR_LINE.test(label) || KEEP_LINE.test(label) || OTHER_START_LINE.test(label);

export function looksLikePlanMenu(menu: Pick<InteractivePrompt, "options">): boolean {
  const labels = menu.options.map((o) => words(o.label));
  return labels.some((label) => isStart(label) || CHANGES_LINE.test(label) || ULTRAPLAN_LINE.test(label));
}

// The lines of this menu that say the intent.
function linesFor(intent: PlanIntent, menu: Pick<InteractivePrompt, "options">): number[] {
  const labels = menu.options.map((o) => words(o.label));
  const planned = labels.some((label) => isStart(label) || ULTRAPLAN_LINE.test(label));
  const says = (label: string) => intent === "clear" ? CLEAR_LINE.test(label) : intent === "keep" ? KEEP_LINE.test(label) : CHANGES_LINE.test(label) || (planned && KEEP_PLANNING_LINE.test(label));
  return labels.flatMap((label, i) => (says(label) ? [i] : []));
}

/**
 * What a plan card's payload asks for, or null when it is not a plan answer.
 * The card's own words win. A payload with no words (an older client) means
 * the numbers it always sent, and only on a menu that is a plan menu: a bare
 * "1" is an option of any other menu.
 */
export function planIntent(poll: PollMessage, menu: Pick<InteractivePrompt, "options">): PlanIntent | null {
  const steps = pollMenuSteps(poll);
  if (steps.length !== 1) return null;
  if (typeof poll.display === "string") {
    const named = DISPLAY_INTENT[words(poll.display).toLowerCase()];
    if (named) return named;
  }
  if (poll.display !== undefined) return null;
  return looksLikePlanMenu(menu) ? KEY_INTENT[steps[0].key] ?? null : null;
}

/** Why an answer has no line to press. Told to the person (lateAnswer.ts), who keeps the words they wrote. */
export type PlanRefusal = "no-clear-line" | "no-keep-line" | "no-changes-line" | "two-lines" | "number-alone";
const NO_LINE: Record<PlanIntent, PlanRefusal> = { clear: "no-clear-line", keep: "no-keep-line", changes: "no-changes-line" };

type Steps = Array<{ key: string; text?: string }>;

/**
 * What this answer does on this menu:
 *  - `steps`: the menu's own line for the intent, its number and nothing else;
 *  - `refuse`: the answer has no line here (no "clear context" line when the
 *    setting that offers it is off, a permission prompt where a plan menu was,
 *    a wording this reads as nothing, two lines that say it). The nearest line
 *    is never pressed instead: "start, keep context" is not the answer to
 *    "start, clear context", and a start line is never the answer to a request
 *    for changes;
 *  - null: not a plan answer at all, so the poll's own steps go on.
 */
export function planLine(menu: InteractivePrompt, poll: PollMessage): { steps: Steps } | { refuse: PlanRefusal } | null {
  // A question's own free-text and checkbox rows, and a menu with no numbers to press, are not this menu.
  if (isAskUserQuestionMenu(menu) || menu.unnumbered) return null;
  const intent = planIntent(poll, menu);
  if (!intent) {
    // A bare number on a plan menu that no plan card sends: "2" is a different line on each menu, so none is guessed.
    const [only] = pollMenuSteps(poll);
    return poll.display === undefined && pollMenuSteps(poll).length === 1 && /^\d+$/.test(only.key) && looksLikePlanMenu(menu) ? { refuse: "number-alone" } : null;
  }
  const found = linesFor(intent, menu);
  if (found.length > 1) return { refuse: "two-lines" };
  return found.length ? { steps: [{ key: String(found[0] + 1) }] } : { refuse: NO_LINE[intent] };
}

/**
 * The keys to press for a poll answer on the menu read right before the first key.
 * Throws the refusal the person reads (LateAnswerError, lateAnswer.ts, loaded here
 * and not at boot) instead of pressing the wrong line or none in silence.
 */
export async function planMenuSteps(menu: InteractivePrompt, poll: PollMessage): Promise<Steps> {
  const line = planLine(menu, poll);
  if (!line) return pollMenuSteps(poll);
  if ("refuse" in line) throw new (await import("./lateAnswer.js")).LateAnswerError(line.refuse, poll);
  return line.steps;
}
