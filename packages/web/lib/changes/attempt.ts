// Which attempt at its change a run is (docs/architecture/changes.md CH12). Every run of the change counts, one the
// reader may not open included, so the number is the same for everybody. Null for a run with no change record, whose
// page stays as it was.
import { CODE_CHANGE_RUNS_MAX, isPrivateLink } from "@codecast/shared/contracts/codeChange";
import type { CodeChangeRun } from "@codecast/shared/contracts/codeChange";
import type { TranslateFn } from "@codecast/shared/i18n";
import type { CodeChangeView } from "./record";

/** One attempt: its number, and its run, or only whether it goes on when the reader may not see it. */
export type AttemptEntry = { n: number; run: CodeChangeRun } | { n: number; run: null; live: boolean };
export type RunAttempt = {
  change: string; title: string;
  /** Which attempt it is, and of how many; null until the change says. */
  n: number | null; of: number | null;
  /** Every attempt, newest first; empty until `n` is known. */
  all: AttemptEntry[];
};

export function runAttemptOf(run: { _id: string; change_short_id?: string | null; change_title?: string | null }, change: (Pick<CodeChangeView, "runs"> & { title?: string }) | undefined): RunAttempt | null {
  if (!run.change_short_id) return null;
  // The answer lists them newest first and stops at a bound: at the bound nobody knows how many came before.
  const runs = change?.runs ?? [];
  const at = runs.length >= CODE_CHANGE_RUNS_MAX ? -1 : runs.findIndex((r) => !isPrivateLink(r) && r._id === run._id);
  const all = at < 0 ? [] : runs.map((r, i): AttemptEntry => (isPrivateLink(r) ? { n: runs.length - i, run: null, live: !!(r as { live?: boolean }).live } : { n: runs.length - i, run: r as CodeChangeRun }));
  return { change: run.change_short_id, title: change?.title ?? run.change_title ?? run.change_short_id, n: at < 0 ? null : runs.length - at, of: at < 0 ? null : runs.length, all };
}

/** What an attempt calls itself. Until its number is known it is an attempt and nothing more. */
export const attemptWords = (a: Pick<RunAttempt, "n" | "of">, t: TranslateFn): string =>
  (!a.n || !a.of ? t("Attempt") : a.of === 1 ? t("Attempt {n}", { n: a.n }) : t("Attempt {n} of {total}", { n: a.n, total: a.of }));
