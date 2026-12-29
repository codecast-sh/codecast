/** A time a decision card is good until (`cast decide --until "<time> :: <what happens without an answer>"`), and what
 *  happens when nobody answers by then. The time never answers, closes or hides a card: once it passes, the card says so
 *  and the session that asked is told to update it. The words here are the ones every surface shows. */

/** Who was told that the time passed: the session that asked, another session on its task, or the role that answers for
 *  its flow. */
export type UntilTold = { to: "asker" | "holder" | "role"; at: number };

export type DecisionUntil = {
  /** Epoch ms. */
  at: number;
  /** What happens without an answer, in the asker's words. */
  then?: string;
  /** The time it had before the last move. */
  moved_from?: number;
  /** The session last sent word that this time passed; it has heard once that message arrived. */
  sent?: { to: "asker" | "holder"; id: string; at: number };
  /** Set once somebody was told that this time passed. */
  told?: UntilTold;
};

/** What an ask or an edit sends. `then` left out keeps the sentence the card has; an empty one takes it off. */
export type UntilInput = { at: number; then?: string };

export const UNTIL_THEN_MAX = 300;

/** Why a time is unusable, or null. A time that has passed is refused, so a card never arrives already late. */
export function invalidUntil(input: UntilInput | null | undefined, now: number): string | null {
  if (!input) return null;
  // Past what a Date can hold a number is no time either, and would draw as "Invalid Date".
  if (Number.isNaN(new Date(input.at).getTime())) return "the time to answer by is not a time";
  if (input.at <= now) return `the time to answer by (${new Date(input.at).toISOString()}) has already passed`;
  if ((input.then?.trim().length ?? 0) > UNTIL_THEN_MAX) return `what happens without an answer is one sentence, ${UNTIL_THEN_MAX} characters at most`;
  return null;
}

/** The card's time after an ask or an edit: undefined changes nothing, null takes the time off. A new time remembers the
 *  one before it and is a new time to be told about; new words on the same time keep both. */
export function nextUntil(current: DecisionUntil | undefined, input: UntilInput | null | undefined): DecisionUntil | undefined {
  if (input === undefined) return current;
  if (input === null) return undefined;
  const then = input.then === undefined ? current?.then : input.then.trim() || undefined;
  const same = current?.at === input.at;
  const moved_from = same ? current?.moved_from : current?.at;
  return {
    at: input.at,
    ...(then ? { then } : {}),
    ...(moved_from !== undefined ? { moved_from } : {}),
    ...(same && current?.sent ? { sent: current.sent } : {}),
    ...(same && current?.told ? { told: current.told } : {}),
  };
}

/** The time of a card asked again. Asked without one it keeps the time it had, unless that has passed: it is a new ask,
 *  and must not arrive already late. */
export function reaskedUntil(current: DecisionUntil | undefined, input: UntilInput | undefined, now: number): DecisionUntil | undefined {
  return input === undefined && untilPassed(current, now) ? undefined : nextUntil(current, input);
}

/** Whether the sentence differs. It is wording, so a card whose sentence changes is read again; its time alone is not. */
export function untilReworded(current: DecisionUntil | undefined, next: DecisionUntil | undefined): boolean {
  return (current?.then ?? "") !== (next?.then ?? "");
}

/** Whether an answer is now due sooner than the person last saw: an earlier time, or a first one the card shows. */
export function untilSooner(current: DecisionUntil | undefined, next: DecisionUntil | undefined): boolean {
  return !!next && (current ? next.at < current.at : !!next.then);
}

export const untilPassed = (until: Pick<DecisionUntil, "at"> | null | undefined, now: number): boolean => !!until && until.at <= now;

/** A time as its reader's clock says it, always with the zone: "Mon, Dec 28, 5:00 PM EST". `timeZone` left out is the
 *  device's own; the server passes the reader's. */
export function untilTime(at: number, timeZone?: string, locale = "en-US"): string {
  return new Date(at).toLocaleString(locale, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", ...(timeZone ? { timeZone } : {}) });
}

type UntilLanguage = { locale: string; t: (message: string, vars?: Record<string, string | number>) => string };

/** How long until, or since, in one unit: "40 min", "5 h", "3 days". */
function span(ms: number, t?: UntilLanguage["t"]): string {
  const min = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  if (min < 60) return t ? t("{count} min", { count: min }) : `${min} min`;
  const hours = Math.round(min / 60);
  if (hours < 48) return t ? t("{count} h", { count: hours }) : `${hours} h`;
  const days = Math.round(hours / 24);
  return t ? t("{count} days", { count: days }) : `${days} days`;
}

const TOLD_WORDS: Record<UntilTold["to"], string> = {
  asker: "The session that asked has been told to update the card.",
  holder: "Another session on its task has been told to update the card.",
  role: "The lead who looks after this work has been asked to update the card.",
};

export type UntilWords = {
  passed: boolean;
  /** "Answer by Mon, Dec 28, 5:00 PM EST", or that the time has passed. */
  lead: string;
  /** "Moved from Mon, Dec 28, 8:00 PM EST". */
  moved?: string;
  /** What happens without an answer. */
  then?: string;
  /** "Answer in 5 h" or "Time passed", for a list row. */
  short: string;
};

/** What a card says about its time, or null when it says nothing. Before the time, a card shows it with the sentence on
 *  what happens without an answer, or once it was moved, which is never unseen; a bare first time only notices that it passed. */
export function untilWords(until: DecisionUntil | null | undefined, now: number, timeZone?: string, language?: UntilLanguage): UntilWords | null {
  if (!until) return null;
  const passed = untilPassed(until, now);
  if (!passed && !until.then && until.moved_from === undefined) return null;
  const t = language?.t;
  const time = (at: number) => untilTime(at, timeZone, language?.locale === "zh-CN" ? "zh-CN" : "en-US");
  const extra = {
    ...(until.moved_from !== undefined ? { moved: t ? t("Moved from {time}", { time: time(until.moved_from) }) : `Moved from ${time(until.moved_from)}` } : {}),
    ...(until.then ? { then: until.then } : {}),
  };
  if (!passed) return { passed, lead: t ? t("Answer by {time}", { time: time(until.at) }) : `Answer by ${time(until.at)}`, short: t ? t("Answer in {time}", { time: span(until.at - now, t) }) : `Answer in ${span(until.at - now)}`, ...extra };
  const lead = [t ? t("This time has passed. You can still answer, but it may be too late for part of it.") : "This time has passed. You can still answer, but it may be too late for part of it.", until.told ? (t ? t(TOLD_WORDS[until.told.to]) : TOLD_WORDS[until.told.to]) : ""].filter(Boolean).join(" ");
  return { passed, lead, short: t ? t("Time passed") : "Time passed", ...extra };
}

/** Everything about a card's time that a screen draws, for the wake signature of a list that holds many cards. */
export const untilSig = (until: DecisionUntil | null | undefined): string => (until ? [until.at, until.then ?? "", until.moved_from ?? "", until.told?.to ?? ""].join("\u0001") : "");

/** A card's time as a list row says it, while the card is open: null when it is settled or shows nothing. */
export function untilShort(card: { status?: string; until?: DecisionUntil | null }, now: number, language?: UntilLanguage): { text: string; passed: boolean } | null {
  const words = card.status === undefined || card.status === "pending" || card.status === "checking" ? untilWords(card.until, now, undefined, language) : null;
  return words && { text: words.short, passed: words.passed };
}
