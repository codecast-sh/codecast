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
import { pollMenuSteps, selectDialogOption, type PollMessage } from "./pollMessage.js";
import { typedRows } from "./typedPollAnswer.js";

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
// The clear line that does only that. Every build so far joins it to a permission mode ("... and bypass
// permissions"), and the button that asks for it says nothing of one, so those are never pressed for it.
const CLEAR_ONLY_LINE = /^yes,\s+clear context(?:\s+\(\d+% used\))?(?:\s+and manually approve edits)?$/i;
const KEEP_LINE = /^yes,\s+manually approve edits\b/i;
const CHANGES_LINE = /^tell claude what to change\b/i;
// The older label of that line. The dialog that confirms stopping an ultraplan
// session has a "No, keep planning" of its own, so this wording counts only on
// a menu that has another plan line beside it.
const KEEP_PLANNING_LINE = /^no,\s+keep planning\b/i;
// Start lines that mean neither of the above. Never pressed, but they show a
// menu is the plan menu when a client sent only keys.
const OTHER_START_LINE = /^yes,\s+(?:auto-accept edits|resume auto mode|and (?:use auto mode|(?:switch to )?bypass permissions))\b/i;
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
// A line's whole text: in a narrow window it wraps, and the parser reads the rest as its description.
const lineOf = (o: InteractivePrompt["options"][number]) => words(o.description ? `${o.label} ${o.description}` : o.label);

const isStart = (label: string) => CLEAR_LINE.test(label) || KEEP_LINE.test(label) || OTHER_START_LINE.test(label);

/** A start line that also changes what Claude may do without asking. */
const loosens = (label: string) => isStart(label) && !KEEP_LINE.test(label) && !CLEAR_ONLY_LINE.test(label);
const bare = (text: string) => words(text).toLowerCase().replace(/ \(\d+% used\)/, "");
const saysAll = (typed: string, line: string) => bare(typed).includes(bare(line));

const isPlanLine = (label: string) => isStart(label) || CHANGES_LINE.test(label) || KEEP_PLANNING_LINE.test(label) || ULTRAPLAN_LINE.test(label);

export function looksLikePlanMenu(menu: Pick<InteractivePrompt, "options">): boolean {
  const labels = menu.options.map(lineOf);
  return labels.some((label) => isStart(label) || CHANGES_LINE.test(label) || ULTRAPLAN_LINE.test(label));
}

// The lines of this menu that say the intent.
function linesFor(intent: PlanIntent, menu: Pick<InteractivePrompt, "options">): number[] {
  const labels = menu.options.map(lineOf);
  const planned = labels.some((label) => isStart(label) || ULTRAPLAN_LINE.test(label));
  const says = (label: string) => intent === "clear" ? CLEAR_ONLY_LINE.test(label) : intent === "keep" ? KEEP_LINE.test(label) : CHANGES_LINE.test(label) || (planned && KEEP_PLANNING_LINE.test(label));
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
export type PlanRefusal = "menu-unread" | "no-such-line" | "loosens-unsaid" | "no-clear-line" | "no-keep-line" | "no-changes-line" | "two-lines" | "number-alone";
/** Why "Start (clear context)" started the plan with the context kept. */
export type ContextKept = "no-line" | "loosens-permissions";
const NO_LINE: Record<PlanIntent, PlanRefusal> = { clear: "no-clear-line", keep: "no-keep-line", changes: "no-changes-line" };

type Steps = Array<{ key: string; text?: string }>;

/**
 * An answer to a plan menu that is not one of the plan card's own: a card the daemon read off
 * the screen, a person's typed reply, or an answer meant for another dialog. It presses the one
 * line it names. Its own key is never the fallback: 1 and Enter are the bypass line on many
 * menus, and "yes" opens every start line.
 */
function ownLine(menu: InteractivePrompt, poll: PollMessage, steps: Steps): { steps: Steps } | { refuse: PlanRefusal } {
  if (menu.misnumbered || menu.options.length > 9) return { refuse: "menu-unread" };
  // A number no plan card sends: "2" is a different line on each menu.
  if (poll.display === undefined) return { refuse: steps.length === 1 && /^\d+$/.test(steps[0].key) ? "number-alone" : "no-such-line" };
  const lines = menu.options.map(lineOf);
  const shown = menu.options.flatMap((o, i) => (words(o.label) === words(String(poll.display)) || lines[i] === words(String(poll.display)) ? [i] : []));
  // What a person typed is read again on this menu: it may have been taken for the first of several lines, or for another dialog's.
  const fits = poll.typed ? typedRows(lines, lines.map((_, i) => i + 1), poll.typed).filter((i, _, all) => all.length > 1 || shown.includes(i)) : shown;
  if (fits.length !== 1 || steps.length !== 1) return { refuse: fits.length > 1 ? "two-lines" : "no-such-line" };
  const [line] = fits;
  // "Yes, clear context" opens a line that also bypasses permissions. Only the line's number or all of its words choose that.
  if (poll.typed && loosens(lines[line]) && !/^\d+$/.test(poll.typed.trim()) && !saysAll(poll.typed, lines[line])) return { refuse: "loosens-unsaid" };
  return { steps: [{ key: String(line + 1) }] };
}

/**
 * What this answer does on this menu:
 *  - `steps`: the menu's own line for the intent, its number and nothing else;
 *  - `steps` with `kept`: a start that asked to clear the context, on a menu whose
 *    lines are all known and none of which only clears it. The plan starts with
 *    "Yes, manually approve edits", the one start that loosens no permission,
 *    and the person is told the context was kept (tellContextKept);
 *  - `refuse`: the answer has no line here (a menu that was not read whole, a
 *    permission prompt where a plan menu was, a wording this reads as nothing, two
 *    lines that say it). A start line is never the answer to a request for changes;
 *  - null: not a plan answer at all, so the poll's own steps go on.
 * An answer that names a line in the menu's own words (a card read off the screen, a
 * typed reply) was numbered by the line's place in a list, which is another line's number
 * once the menu was not read whole. A plan menu then gets no key at all, and any other
 * numbered menu gets the number the line shows on screen. A plan menu read whole gets a
 * key only when exactly one of its lines fits (ownLine).
 */
export function planLine(menu: InteractivePrompt, poll: PollMessage): { steps: Steps; kept?: ContextKept } | { refuse: PlanRefusal } | null {
  if (menu.unnumbered) return null;
  // A question's card knows the question's own options, so its numbers are right whatever was read here. A typed reply was read off this screen.
  if (isAskUserQuestionMenu(menu) && !(menu.misnumbered && poll.typed)) return null;
  const intent = planIntent(poll, menu);
  const steps = pollMenuSteps(poll);
  if (!intent && looksLikePlanMenu(menu)) return ownLine(menu, poll, steps);
  if (!intent && steps.some((step) => /^\d+$/.test(step.key))) {
    const row = steps.length === 1 && poll.display !== undefined ? selectDialogOption(menu.options, steps[0].key, poll.display) : undefined;
    const number = row && (menu.misnumbered ?? menu.options.map((_, i) => i + 1))[menu.options.indexOf(row)];
    if (number && number <= 9) return { steps: [{ key: String(number) }] };
    if (number || menu.misnumbered) return { refuse: "menu-unread" };
  }
  if (!intent) return null;
  // A line's place is its number only on a menu read from its line 1, and a two digit number would press its first digit.
  if (menu.misnumbered || menu.options.length > 9) return { refuse: "menu-unread" };
  const press = ([line]: number[]) => ({ steps: [{ key: String(line + 1) }] });
  const found = linesFor(intent, menu);
  if (found.length > 1) return { refuse: "two-lines" };
  if (found.length) return press(found);
  const lines = menu.options.map(lineOf);
  const manual = linesFor("keep", menu);
  if (intent !== "clear" || manual.length !== 1 || !lines.every(isPlanLine)) return { refuse: NO_LINE[intent] };
  return { ...press(manual), kept: lines.some((line) => CLEAR_LINE.test(line)) ? "loosens-permissions" : "no-line" };
}

/**
 * The keys to press for a poll answer on the menu read right before the first key.
 * Throws the refusal the person reads (LateAnswerError, lateAnswer.ts, loaded here
 * and not at boot) instead of pressing the wrong line or none in silence.
 */
export async function planMenuSteps(menu: InteractivePrompt, poll: PollMessage): Promise<{ steps: Steps; kept?: ContextKept }> {
  const line = planLine(menu, poll);
  if (!line) return { steps: pollMenuSteps(poll) };
  if ("refuse" in line) throw new (await import("./lateAnswer.js")).LateAnswerError(line.refuse, poll);
  return line;
}

const KEPT_BECAUSE: Record<ContextKept, string> = {
  "no-line": "Claude's menu has no line that clears it",
  "loosens-permissions": "on Claude's menu, clearing it also lets Claude work without asking you",
};

/**
 * The plan started, but not the way its button says: a row in the session tells the person. Written after
 * the key press, and a row that cannot be saved is only logged: an error here would send the answer again.
 */
export async function tellContextKept(
  sync: { addMessage(m: { conversationId: string; role: "system"; subtype: string; timestamp: number; content: string }): Promise<unknown> } | null | undefined,
  conversationId: string | undefined,
  kept: ContextKept,
  log: (line: string) => void,
): Promise<void> {
  const content = `The plan started, but the context was kept: ${KEPT_BECAUSE[kept]}. Claude asks before each edit.`;
  log(`[plan-menu] ${content}`);
  if (!sync || !conversationId) return;
  await sync.addMessage({ conversationId, role: "system", subtype: "plan_context_kept", timestamp: Date.now(), content })
    .catch((err: unknown) => log(`[plan-menu] could not save that row: ${String(err)}`));
}
