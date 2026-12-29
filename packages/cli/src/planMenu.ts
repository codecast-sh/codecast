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
//
// The same holds for every other answer that carries words, on every menu: the
// words pick the line, and the number it came with is no more than where that
// line stood on another screen (lineThatSays).
import { randomUUID } from "node:crypto";
import { isAskUserQuestionMenu, type InteractivePrompt, writeInKey } from "./interactivePrompt.js";
import { pollMenuSteps, type PollMessage } from "./pollMessage.js";
import { lineSays, linesThatSay, wholeLine, type MenuLine } from "./typedPollAnswer.js";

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
const lineOf = (o: MenuLine) => words(wholeLine(o));

const isStart = (label: string) => CLEAR_LINE.test(label) || KEEP_LINE.test(label) || OTHER_START_LINE.test(label);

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
export type PlanRefusal = "menu-unread" | "no-such-line" | "not-a-line" | "no-clear-line" | "no-keep-line" | "no-changes-line" | "two-lines" | "number-alone" | "above-nine";
/** Why "Start (clear context)" started the plan with the context kept. */
export type ContextKept = "no-line" | "loosens-permissions";
const NO_LINE: Record<PlanIntent, PlanRefusal> = { clear: "no-clear-line", keep: "no-keep-line", changes: "no-changes-line" };

type Steps = Array<{ key: string; text?: string }>;

/** A line that says no and nothing else: "No, and tell Claude what to do differently", not "No limits". */
const REFUSAL = /^(?:no|deny|cancel|reject|decline)(?=$|[,.]|\s\()/i;

// A menu that can give permission or trust, by what it asks or by any of its lines. "Always allow" and "Trust and continue" do not start with Yes.
const GIVES_LEAVE_LINE = /^(?:yes|no|deny|reject|decline|allow|always|accept|approve|proceed|continue|enable|grant|turn on|use this)\b/i;
const GIVES_LEAVE = /\b(?:trust|permissions?|allow|approve|bypass|mcp servers?|auto[- ]?(?:mode|accept)|do you want to (?:proceed|allow|make|create|use|run))\b/i;
const givesLeave = (menu: InteractivePrompt) => looksLikePlanMenu(menu) || GIVES_LEAVE.test(menu.question) || menu.options.some((line) => GIVES_LEAVE_LINE.test(line.label) || GIVES_LEAVE.test(lineOf(line)));

/**
 * The lines a person's typed words choose: the ones that are the words, whole. A sentence that holds a line's words can
 * say the opposite ("don't pick yes, auto-accept edits"), put a condition on it, or open several lines ("yes"). On a
 * menu that gives no permission, such as the list of models, opening words are enough when they open one line. On one
 * that does, only a bare "no" is, for the one line that only refuses: it loosens nothing, and the agent waits.
 */
function typedLines(menu: InteractivePrompt, typed: string, question: boolean): number[] {
  const says = linesThatSay(menu.options, typed, { question, typed: true });
  if (says.length || question || looksLikePlanMenu(menu)) return says;
  const text = words(typed).toLowerCase().replace(/[.!]+$/, "");
  const opens = menu.options.flatMap((line, i) => (words(line.label).toLowerCase().startsWith(text) && !/^\w/.test(words(line.label).slice(text.length)) ? [i] : []));
  return opens.length === 1 && (!givesLeave(menu) || REFUSAL.test(menu.options[opens[0]].label)) ? opens : [];
}

/**
 * An answer that carries words, on any menu: it presses the one line on screen that says exactly those words, by the
 * number that line shows. Its own key was read off another screen, and is never the fallback: a plan answer that arrives
 * when an edit prompt is up would press "2", which allows every edit. An answer meant for another dialog, a line that is
 * there twice and a line cut off the screen press nothing.
 */
function lineThatSays(menu: InteractivePrompt, poll: PollMessage, steps: Steps): { steps: Steps } | { refuse: PlanRefusal } {
  const question = isAskUserQuestionMenu(menu);
  const numbers = menu.misnumbered ?? menu.options.map((_, i) => i + 1);
  const none = { refuse: menu.misnumbered ? "menu-unread" : poll.typed === undefined ? "no-such-line" : "not-a-line" } as const;
  const display = String(poll.display);
  // "Continue (confirm)" on a confirmation's card is "Continue" when the person typed it.
  const options = menu.isConfirmation && !/\(/.test(display) ? menu.options.map((line) => ({ label: line.label.replace(/ \([^)]*\)$/, "") })) : menu.options;
  let fits = linesThatSay(options, display, { question });
  if (poll.typed !== undefined && !menu.isConfirmation) {
    const typed = poll.typed.trim();
    // The line it was read as on the card of its time must be the line it is now: a "yes" or a "1" typed for one dialog is not an answer to the next.
    const chosen = /^\d$/.test(typed) && typed !== writeInKey(menu) ? [numbers.indexOf(Number(typed))] : typedLines(menu, typed, question);
    fits = fits.filter((i) => chosen.includes(i));
  }
  if (fits.length > 1) return { refuse: "two-lines" };
  if (!fits.length || steps.length !== 1) return none;
  if (menu.isConfirmation) return { steps: [{ key: fits[0] === 0 ? "Enter" : "Escape" }] };
  // Two digits would press the first of them.
  return numbers[fits[0]] <= 9 ? { steps: [{ key: String(numbers[fits[0]]) }] } : { refuse: "menu-unread" };
}

/**
 * A card's answer to several questions, or to one that takes several picks: a digit for each, and the labels joined by
 * commas into one text. Only the first question is on screen, so its picks are what can be compared: each must be the
 * line at that number, and the text must start with one. The rest of the keys then belong to the same form.
 */
function formFits(menu: InteractivePrompt, poll: PollMessage, steps: Steps): boolean {
  const digits = steps.slice(0, steps.findIndex((step) => !/^\d$/.test(step.key)) >>> 0).map((step) => Number(step.key));
  const numbers = menu.misnumbered ?? menu.options.map((_, i) => i + 1);
  const picks = (menu.multiSelect ? digits : digits.slice(0, 1)).map((n) => menu.options[numbers.indexOf(n)]);
  const question = isAskUserQuestionMenu(menu);
  const parts = String(poll.display).split(", ");
  // A label can hold a comma, so every run of parts counts.
  const saidFrom = (line: MenuLine | undefined, start: number) => !!line && parts.some((_, end) => end >= start && lineSays(line, parts.slice(start, end + 1).join(", "), { question }) !== null);
  // Picks are sent in the order of their numbers and named in the order they were ticked.
  return picks.some((line) => saidFrom(line, 0)) && picks.every((line) => (menu.multiSelect ? parts.some((_, start) => saidFrom(line, start)) : saidFrom(line, 0)));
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
 *  - any other answer with words presses the one line that says them (lineThatSays);
 *  - null: an answer without words, whose own keys go on. A plan menu takes no bare number but the plan card's.
 */
export function planLine(menu: InteractivePrompt, poll: PollMessage, answersThisCall = false): PlanLine {
  const line = lineFor(menu, poll);
  // The late check found the question this card answers still open, and a question is on screen: its numbers are that
  // question's own, also for an option that has scrolled off or is drawn in a way the words cannot be compared with.
  // Not a form's: someone may have answered its first question at the terminal, and its first key is for that one.
  // One digit is one question's, with Right and Enter behind it where that takes several picks. "1 2 Right Enter" can be two picks or two questions, and `multi` only says that some question takes several.
  const oneQuestion = /^\d(?: Right Enter)?$/.test((poll.steps?.map((step) => step.key) ?? poll.keys ?? []).join(" "));
  return line && "refuse" in line && answersThisCall && oneQuestion && poll.typed === undefined && isAskUserQuestionMenu(menu) ? null : line;
}

type PlanLine = { steps: Steps; kept?: ContextKept } | { refuse: PlanRefusal } | null;

function lineFor(menu: InteractivePrompt, poll: PollMessage): PlanLine {
  const steps = pollMenuSteps(poll);
  if (!steps.length) return null;
  const worded = poll.display !== undefined;
  // The rows carry no digits: the daemon moves the highlight to the row that says the words. Any other key has to name a row as well.
  if (menu.unnumbered) return worded && steps.some((step) => !/^\d+$/.test(step.key)) && !linesThatSay(menu.options, String(poll.display)).length ? { refuse: "no-such-line" } : null;
  const question = isAskUserQuestionMenu(menu);
  // A question menu is known by its free-text row, whose wording changes between builds, so a form is refused only where none can be: on a plan and on a Yes or No.
  const form = question || !menu.options.some((line) => /^(?:yes|no)\b/i.test(line.label));
  // A number of two digits has no key: it would tick the options of its digits.
  if (form && worded && steps.length > 1 && steps.some((step) => /^\d{2,}$/.test(step.key))) return { refuse: "above-nine" };
  if (form && worded && (poll.multi || steps.length > 1)) return formFits(menu, poll, steps) ? { steps } : { refuse: menu.misnumbered ? "menu-unread" : "no-such-line" };
  const intent = question ? null : planIntent(poll, menu);
  if (!intent) {
    const plan = !question && looksLikePlanMenu(menu);
    if (plan && (menu.misnumbered || menu.options.length > 9)) return { refuse: "menu-unread" };
    if (worded) return lineThatSays(menu, poll, steps);
    if (plan) return { refuse: steps.length === 1 && /^\d+$/.test(steps[0].key) ? "number-alone" : "no-such-line" };
    return menu.misnumbered && !question ? { refuse: "menu-unread" } : null;
  }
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
export async function planMenuSteps(menu: InteractivePrompt, poll: PollMessage, answersThisCall = false): Promise<{ steps: Steps; kept?: ContextKept }> {
  const line = planLine(menu, poll, answersThisCall);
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
  sync: { addMessage(m: { conversationId: string; messageUuid: string; role: "system"; subtype: string; timestamp: number; content: string }): Promise<unknown> } | null | undefined,
  conversationId: string | undefined,
  kept: ContextKept,
  log: (line: string) => void,
): Promise<void> {
  const content = `The plan started, but the context was kept: ${KEPT_BECAUSE[kept]}. Claude asks before each edit.`;
  log(`[plan-menu] ${content}`);
  if (!sync || !conversationId) return;
  await sync.addMessage({ conversationId, messageUuid: `plan-context-kept-${randomUUID()}`, role: "system", subtype: "plan_context_kept", timestamp: Date.now(), content })
    .catch((err: unknown) => log(`[plan-menu] could not save that row: ${String(err)}`));
}
