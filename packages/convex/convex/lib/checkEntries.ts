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

const isRun = (c: CheckEntry) => /^\d+$/.test(c.external_id ?? "");

/**
 * Whether `held` already says more than `entry` does of the same check on the same commit. A run's deliveries come in
 * any order: once it has finished, its own `created` is no news, and neither is an earlier run once a re-run was heard.
 * GitHub numbers check runs in the order it starts them. Commit statuses have an order of their own (githubNews.ts).
 */
function outruns(held: CheckEntry, entry: CheckEntry): boolean {
  if (!isRun(held) || !isRun(entry) || !sameCheck(held, entry) || (held.sha && entry.sha && held.sha !== entry.sha)) return false;
  if (held.external_id !== entry.external_id) return Number(held.external_id) > Number(entry.external_id);
  return held.status === "completed" && entry.status !== "completed";
}

/**
 * Fold one check into the list, replacing the entry it re-runs (sameCheck); the same list when it is no news (outruns).
 * Real detail also evicts any synthetic suite entry, which only ever stood in
 * for per-run detail that had not arrived yet.
 */
export function upsertCheck(existing: CheckEntry[], entry: CheckEntry): CheckEntry[] {
  if (existing.some((c) => outruns(c, entry))) return existing;
  const incomingIsReal = !isSyntheticSuite(entry);
  const sameCommit = (c: CheckEntry) => !c.sha || !entry.sha || c.sha === entry.sha;
  return [...existing.filter((c) => !sameCheck(c, entry) && !(incomingIsReal && isSyntheticSuite(c) && sameCommit(c))), entry];
}

/**
 * The checks once `head` is the head: what was `heard` of that commit (githubNews.checksHeardOf), over what the row already
 * lists of it. A check ran on one commit, so those of any other go.
 */
export function checksOnHead(row: { head_sha?: string; checks?: CheckEntry[] }, head: string, heard: CheckEntry[]): CheckEntry[] {
  // An entry from before checks named their commit ran on the head they were stored under.
  const listed = (row.checks ?? []).filter((c) => (c.sha ? c.sha === head : !row.head_sha || row.head_sha === head));
  // Folded name by name, as only checks of one name replace each other: a commit can have thousands.
  const byName = new Map<string, CheckEntry[]>();
  for (const c of [...listed, ...heard].sort((a, b) => a.updated_at - b.updated_at)) byName.set(c.name, upsertCheck(byName.get(c.name) ?? [], c));
  const checks = [...byName.values()].flat().sort((a, b) => a.updated_at - b.updated_at);
  // A suite's own entry only stands in where no run of the commit is known.
  return checks.some((c) => !isSyntheticSuite(c)) ? checks.filter((c) => !isSyntheticSuite(c)) : checks;
}
