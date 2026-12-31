// The reviews a change is part of, as data (ConsequentialSwitch SwitchLedger). Dropping one (docs/architecture/changes.md
// CH12) is final: the record never opens again, and its branch's name holds no later change. Hiding a session (CH14)
// or moving it away leaves the changes it made with the team.
import type { SwitchLedger, SwitchRow } from "./ConsequentialSwitch";
import type { DropFacts } from "../../lib/changes/page";
import type { TranslateFn } from "@codecast/shared/i18n";

/** Whether its pull request is a choice: one is open that this reader may see. */
export const canKeepPull = (f: DropFacts): boolean => !!f.pull;

/** `keep`: the change is dropped, and its pull request stays open. */
export function dropLedger(change: { short_id: string; title: string; branch?: string }, f: DropFacts, keep: boolean, t: TranslateFn): SwitchLedger {
  const going = f.runs.length + (f.unseenRun ? 1 : 0);
  const pull = f.pull ? `${f.pull.repository}#${f.pull.number}` : null;
  const left = [...(pull && keep ? [t("{pull}, still open", { pull })] : []), ...(f.unseenPull ? [t("a private pull request, still open")] : [])];
  const rows: SwitchRow[] = [
    ...(going ? [{ k: t("Stops"), v: t("{count, plural, one {the run going now} other {# runs going now}}", { count: going }), tone: "warn" as const }] : []),
    ...(f.asks ? [{ k: t("Takes back"), v: t("The question waiting for an answer"), tone: "warn" as const }] : []),
    ...(f.approved ? [{ k: t("Withdraws"), v: t("The approval it has"), tone: "warn" as const }] : []),
    ...(pull && !keep ? [{ k: t("Closes"), v: pull, tone: "warn" as const }] : []),
    { k: t("Stays"), v: t("Its branch and commits"), ...(left.length ? { list: left } : {}) },
    { k: t("Final"), v: t("Cannot be undone"), tone: "warn", ...(change.branch ? { list: [t("No later change can use the branch name {branch}", { branch: change.branch })] } : {}) },
  ];
  const drop = t("Drop {id}", { id: change.short_id });
  return { name: drop, subject: change.title, shift: null, figures: [], rows, confirm: drop, keep: t("Not now") };
}

/** The changes a review names before it counts the rest. */
const NAMED = 8;

type Staying = ReadonlyArray<{ short_id: string; title: string }>;

/** The changes that stay, a line apiece, the first few by name. */
export const stayingLines = (stay: Staying, t: TranslateFn): string[] =>
  [...stay.slice(0, NAMED).map((c) => `${c.short_id} ${c.title}`), ...(stay.length > NAMED ? [t("{count} more", { count: stay.length - NAMED })] : [])];

/**
 * `stay`: the team's changes a session made, which hiding it leaves with the team; null while nothing has said which.
 * `how`: the session moves to the workspace named instead, or `all` of the person's sessions with the team are hidden.
 */
export function hideLedger(session: string, stay: Staying | null, t: TranslateFn, how: { move?: string; all?: boolean } = {}): SwitchLedger {
  const list = stay ? stayingLines(stay, t) : undefined;
  return {
    name: how.move ? t("Move to {name}", { name: how.move }) : t("Hide from the team"), subject: session, shift: null, figures: [],
    rows: [
      { k: how.move ? t("Moves") : t("Hides"), v: how.all ? t("Every session you shared with it") : t("This session") },
      { k: t("Stays"), v: stay ? t("{count, plural, one {# change, with the team} other {# changes, with the team}}", { count: stay.length }) : how.all ? t("Your changes, not read yet") : t("Its changes, not read yet"), tone: "warn", ...(list ? { list } : {}) },
    ],
    confirm: how.move ? t("Move") : t("Hide"),
    keep: t("Not now"),
  };
}
