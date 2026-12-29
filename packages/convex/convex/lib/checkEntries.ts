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
function upsertCheck(existing: CheckEntry[], entry: CheckEntry): CheckEntry[] {
  if (existing.some((c) => outruns(c, entry))) return existing;
  const incomingIsReal = !isSyntheticSuite(entry);
  const sameCommit = (c: CheckEntry) => !c.sha || !entry.sha || c.sha === entry.sha;
  return [...existing.filter((c) => !sameCheck(c, entry) && !(incomingIsReal && isSyntheticSuite(c) && sameCommit(c))), entry];
}

// A check ran on one commit. Pushes can be worked off late (lateWebhooks) while CI's own deliveries go on, so a check
// may come before the push of its commit, and heads are written on the way to a newer one. Only the checks of a head
// known to be passed over are let go; one of a commit not heard of yet waits in `checks_aside` until that is the head.
export type HeldChecks = { head_sha?: string; checks?: CheckEntry[]; checks_aside?: CheckEntry[]; passed_heads?: string[] };

const ASIDE_MAX = 200;
const PASSED_MAX = 50;

/** Keep checks of commits other than the head, the newest `ASIDE_MAX`. */
export function setAside(held: HeldChecks, entries: CheckEntry[]): CheckEntry[] {
  let aside = held.checks_aside ?? [];
  for (const e of entries) {
    if (!e.sha || e.sha === held.head_sha || held.passed_heads?.includes(e.sha)) continue;
    aside = [...aside.filter((c) => c.sha !== e.sha), ...upsertCheck(aside.filter((c) => c.sha === e.sha), e)];
  }
  return aside.slice(-ASIDE_MAX);
}

/**
 * Fold a check that came in. One of a commit that is not the head waits aside for its push: among the head's own it could
 * turn a failure there into a pass. `held` itself comes back when the check is no news.
 */
export function foldCheck<T extends HeldChecks>(held: T, entry: CheckEntry): T {
  if (entry.sha && held.head_sha && entry.sha !== held.head_sha) return { ...held, checks_aside: setAside(held, [entry]) };
  const checks = held.checks ?? [];
  const next = upsertCheck(checks, entry);
  if (next === checks) return held;
  // With no head known, what another commit's check takes the place of stays too.
  const replaced = checks.filter((c) => c.sha !== entry.sha && !next.includes(c));
  return { ...held, checks: next, checks_aside: setAside(held, replaced) };
}

/**
 * The checks once `head` is the head and `passed` are known to be passed over. `statuses`: the commit statuses heard of
 * `head`, which name no pull request and so found none while another commit was its head.
 */
export function settleChecks(held: HeldChecks, head: string, passed: (string | undefined)[], statuses: CheckEntry[] = []): Required<Omit<HeldChecks, "head_sha">> {
  const passed_heads = [...new Set([...(held.passed_heads ?? []), ...passed, held.head_sha])].filter((s): s is string => !!s && s !== head).slice(-PASSED_MAX);
  // An entry from before checks named their commit ran on the head they were stored under.
  const pool = [...(held.checks_aside ?? []), ...(held.checks ?? []), ...statuses]
    .filter((c) => (c.sha ? !passed_heads.includes(c.sha) : !held.head_sha || held.head_sha === head))
    .sort((a, b) => Number(isSyntheticSuite(b)) - Number(isSyntheticSuite(a)) || a.updated_at - b.updated_at);
  return {
    checks: pool.filter((c) => !c.sha || c.sha === head).reduce(upsertCheck, [] as CheckEntry[]),
    checks_aside: setAside({ head_sha: head, passed_heads }, pool),
    passed_heads,
  };
}
