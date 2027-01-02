// Turn a person's typed reply to a scraped terminal menu into the same poll
// payload the web card sends when that option is clicked, or null when the
// text names no option (it then delivers as an ordinary message).
//
// A choice is always sent as the option's number key, never as a count of Down
// presses: the menu's highlight does not start on the first row (/model opens
// on the CURRENT model), so counted arrows land on the wrong option. The
// injector already knows how to press a number key on every menu shape,
// numbered or not.
//
// A bare number picks that row. It must be tried before labels, because labels
// contain digits too: "1" otherwise matched "Fable 5.1" in the /model menu.
//
// Text names an option by the option's own words: the whole label, or its
// opening words (not on a menu that gives permission: see typedLines in
// planMenu.ts). A word met in the middle of a label names nothing: "continue"
// read as "Wait here, then continue automatically at Oct 5 at 3pm".
//
// A limit dialog is never answered by text. It is a park whose options are
// billing actions and a day-long wait; delivery dismisses it and types the
// message at the composer instead.

import { isUsageLimitDialog } from "@codecast/shared/contracts";
import { isAskUserQuestionMenu, writeInKey } from "./interactivePrompt.js";
import { pollMenuSteps, type PollMessage } from "./pollMessage.js";

// `toolUseId`: the agent's call the menu belongs to, when the transcript named it (a scraped dialog has none).
type TypedPrompt = { options: MenuLine[]; isConfirmation?: boolean; toolUseId?: string; misnumbered?: number[] };

type SyncedCalls = { toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>; toolResults?: Array<{ toolUseId: string }> };

/**
 * The agent's question that a sync pass found open and that a typed reply would answer: the last one with no
 * result in the pass. Null when `pending` already stands for a menu, unless it stands for an earlier question.
 */
export function newlyAsked(messages: readonly SyncedCalls[], pending: { toolUseId?: string } | undefined) {
  const answered = new Set(messages.flatMap((m) => m.toolResults ?? []).map((r) => r.toolUseId));
  const asked = messages.flatMap((m) => m.toolCalls ?? []).filter((c) => c.name === "AskUserQuestion" && !answered.has(c.id)).pop();
  if (!asked || (pending && (!pending.toolUseId || pending.toolUseId === asked.id))) return null;
  return asked;
}

const callOf = (prompt: TypedPrompt) => (prompt.toolUseId ? { tool_use_id: prompt.toolUseId } : {});
// The person's words, as typed, ride along with the option they were read as (PollMessage.typed).
const typedOf = (content: string) => ({ typed: content.trim() });
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

export type MenuLine = { label: string; description?: string; labelRest?: string };
/** A line's whole text: where it wraps, the parser reads the rows after the first as its description, or beside a side preview as `labelRest`. */
export const wholeLine = (line: MenuLine) => [line.label, line.labelRest ?? line.description].filter(Boolean).join(" ");

/**
 * Words without what differs between a card and the screen. A label that wraps inside a word (a long path, Japanese,
 * Chinese) has no space there, so spaces do not count. Every client sends a label without its "(Recommended)", the
 * parser takes ticks out, and the share of context a plan line names moves while the menu is open.
 */
const bare = (s: string) => s.replace(/[\s✓✗✔☑]+/g, "").toLowerCase().replace("(recommended)", "").replace(/\(\d+%used\)/, "");
const isYesOrNo = (line: MenuLine) => /^(?:yes|no)\b/i.test(line.label);

/**
 * How well a line says exactly these words: 0 as they stand, 1 but for spaces and case, 2 up to one of its rows, or null.
 * `question`: the agent's question, whose options have descriptions. A Yes or No of the terminal's own has none, so its
 * rows belong to the line. A card may still name such a line by its first row, which is all a card read off the screen
 * holds. A person has to type it whole (`typed`).
 */
export function lineSays(line: MenuLine, text: string, { question = false, typed = false } = {}): 0 | 1 | 2 | null {
  const words = bare(text);
  if (!words) return null;
  const own = question || !isYesOrNo(line);
  const names = [...(typed && !own && line.description ? [] : [line.label]), wholeLine(line)];
  if (names.some((name) => norm(name) === norm(text))) return 0;
  if (names.some((name) => bare(name) === words)) return 1;
  const first = bare(line.label);
  return own && first && words.startsWith(first) && bare(wholeLine(line)).startsWith(words) ? 2 : null;
}

/** The lines that say these words best, by place. */
export function linesThatSay(lines: readonly MenuLine[], text: string, how: { question?: boolean; typed?: boolean } = {}): number[] {
  const fits = lines.map((line) => lineSays(line, text, how));
  const best = [0, 1, 2].find((fit) => fits.some((f) => f === fit));
  return best === undefined ? [] : fits.flatMap((f, i) => (f === best ? [i] : []));
}

/**
 * The label to write in for an answer that picks one option numbered above 9, on a menu with a write-in row; null for any
 * other answer. Such a number has no key: its first digit would pick another option (jx723v2, 2026-12-26). A question that
 * takes several picks sends its one pick with Right and Enter behind it. The answer's own label is written, whole where the
 * screen wraps it.
 */
export function labelToWriteIn(menu: TypedPrompt, poll: PollMessage): string | null {
  const keys = pollMenuSteps(poll).map((step) => step.key).join(" ");
  if (!/^\d{2,}(?: Right Enter)?$/.test(keys) || poll.display === undefined || !writeInKey(menu)) return null;
  const label = String(poll.display).trim();
  return linesThatSay(menu.options, label, { question: true }).length === 1 ? label : null;
}

export function typedPollAnswer(prompt: TypedPrompt, content: string): string | null {
  const text = norm(content);
  if (!text || prompt.options.length === 0) return null;
  if (isUsageLimitDialog(prompt.options.map(o => o.label))) return null;

  if (prompt.isConfirmation) {
    const labelHead = (i: number) => prompt.options[i] ? norm(prompt.options[i].label).split(" (")[0] : null;
    const confirmHead = labelHead(0);
    const cancelHead = labelHead(1);
    const whole = (i: number) => prompt.options[i] && norm(prompt.options[i].label);
    if (/^(continue|enter|yes|ok|confirm|proceed|accept|y|1)$/.test(text) || text === confirmHead || text === whole(0)) {
      return JSON.stringify({ __cc_poll: true, keys: ["Enter"], display: "Continue", ...typedOf(content), ...callOf(prompt) });
    }
    if (/^(cancel|escape|esc|no|quit|n|2)$/.test(text) || text === cancelHead || text === whole(1)) {
      return JSON.stringify({ __cc_poll: true, keys: ["Escape"], display: "Cancel", ...typedOf(content), ...callOf(prompt) });
    }
    return null;
  }

  const labels = prompt.options.map(o => norm(o.label));
  // The number each row shows: its place, unless the menu was not read from its first line.
  const numbers = prompt.misnumbered ?? labels.map((_, i) => i + 1);
  const pick = (i: number) => JSON.stringify({ __cc_poll: true, keys: [String(numbers[i])], display: prompt.options[i].label, ...typedOf(content), ...callOf(prompt) });
  let idx = -1;
  // Antigravity's write-in row is no answer by itself: the card does not show it, so its number or name is the person's words.
  const writeIn = writeInKey(prompt);
  if (/^\d+$/.test(text) && text !== writeIn) {
    idx = numbers.indexOf(Number(text));
  } else {
    const question = !!prompt.toolUseId || isAskUserQuestionMenu(prompt);
    const says = linesThatSay(prompt.options, content, { question, typed: true });
    // The agent's question takes words too, so any that do not name one option go to it whole (typedMenuReply). On another
    // dialog the option they come nearest to is only a reading: planMenu.ts presses it when the words are enough.
    if (question) return says.length === 1 && String(numbers[says[0]]) !== writeIn ? pick(says[0]) : null;
    const start = text.replace(/[.!]+$/, "");
    idx = says[0] ?? labels.findIndex(l => text.includes(l) || (!!start && l.startsWith(start) && /\W/.test(l.charAt(start.length))));
  }
  return idx < 0 ? null : pick(idx);
}

// A person's message while the agent's question menu is open answers it.
// Text that names an option picks it; any other text is a free-text answer,
// the one the card's own text box sends: the menu is declined and the words
// typed at the prompt (pollDeclineText). Held instead, the message waited on a
// card the person had chosen not to use, and everything queued behind it
// waited too (Alex Green: "Sorry typo I meant do all your suggestions" on
// 2026-10-25, then "Update" and "Latest?" for 17 hours on 2026-10-31). The
// terminal's own dialogs (a permission confirmation, the safeguards
// interstitial, a limit park) are not the agent asking, and keep their hold.
export function typedMenuReply(prompt: TypedPrompt & { unnumbered?: boolean }, content: string): string | null {
  if (!isAskUserQuestionMenu(prompt)) return null;
  const named = typedPollAnswer(prompt, content);
  if (named) return named;
  const text = content.trim();
  return text ? JSON.stringify({ __cc_poll: true, text, ...callOf(prompt) }) : null;
}
