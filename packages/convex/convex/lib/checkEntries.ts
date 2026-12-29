// The checks a pull request row lists: which two entries are the same check, and how a new one folds in
// (githubWebhooks.applyChecksToPR).
import { GITHUB_ACTIONS_APP, type CheckEntry } from "./gitRefs";

/**
 * An entry we invented from a check_suite because no per-run detail arrived.
 * The prefix is written by processCheckSuiteEvent and read only here.
 */
export function isSyntheticSuite(entry: CheckEntry): boolean {
  return !!entry.external_id?.startsWith("suite:");
}

/**
 * Whether two entries describe the same check, so the newer one replaces the
 * older.
 *
 * GitHub issues a fresh check_run id every time a check re-runs, so keying on
 * that id files the re-run as a SECOND check and leaves the old failure
 * standing beside it. checks_state would then read failure forever, never
 * return to success, and the green wake would be unreachable. The name is the
 * stable identity across re-runs, and matrix legs already carry distinct names
 * ("test (ubuntu)"). The id stays on the entry as metadata.
 *
 * The name alone is too coarse for a workflow that runs one job on both push
 * and pull_request: GitHub lists two runs on the commit, one per suite, and
 * folding them into one row shows whichever reported last. When the suite's
 * triggering event is known, the name is keyed with it. When only one side
 * knows its event (the workflow_run delivery for the other has not arrived),
 * the suite id decides: the same suite is the same check.
 *
 * Deliveries are not ordered, so both suites' check_runs can land before
 * either workflow_run. Neither side knows its event then, and the name alone
 * would fold the second suite onto the first and let a success overwrite a
 * failure. The check_run payload itself says which app owns the run, so an
 * Actions check is keyed by its suite until the event is learned; the suite
 * stays on the entry, and the later delivery for the same suite (event now
 * known) replaces it by suite, so nothing is re-keyed. Checks that never learn
 * an event (commit statuses, other apps) keep the name alone.
 */
function sameCheck(a: CheckEntry, b: CheckEntry): boolean {
  if (a.name !== b.name) return false;
  if (a.event && b.event) return a.event === b.event;
  const sameSuite = !!a.suite_id && a.suite_id === b.suite_id;
  if (a.event || b.event) return sameSuite;
  if (a.app === GITHUB_ACTIONS_APP || b.app === GITHUB_ACTIONS_APP) return sameSuite;
  return true;
}

/** The checks that stand for `head`: a check ran on one commit and says nothing about the next one pushed. */
export function checksOn(checks: CheckEntry[] | undefined, head: string | undefined): CheckEntry[] {
  return (checks ?? []).filter((c) => !!c.sha && c.sha === head);
}

/**
 * Whether `entry` is the same check's run on an earlier commit than `held`, heard late. GitHub numbers check runs in the
 * order it starts them; a commit status has no number, and the last one heard stands.
 */
function ranBefore(entry: CheckEntry, held: CheckEntry): boolean {
  return !!entry.sha && !!held.sha && entry.sha !== held.sha && Number(entry.external_id) < Number(held.external_id);
}

/**
 * Fold one check into the list, replacing the entry it re-runs (sameCheck).
 * Real detail also evicts any synthetic suite entry, which only ever stood in
 * for per-run detail that had not arrived yet.
 */
export function upsertCheck(existing: CheckEntry[] | undefined, entry: CheckEntry): CheckEntry[] {
  if (existing?.some((c) => sameCheck(c, entry) && ranBefore(entry, c))) return existing;
  const incomingIsReal = !isSyntheticSuite(entry);
  const rest = (existing ?? []).filter(
    (c) => !sameCheck(c, entry) && !(incomingIsReal && isSyntheticSuite(c)),
  );
  return [...rest, entry];
}
