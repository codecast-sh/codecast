// The daemon's once-a-minute look at the pull requests a person shepherds without the GitHub App
// (docs/architecture/pull-requests.md S7). hostWorkTicks.ts loads this module only when the machine's
// `shepherd_polling` setting is on, so a machine that never turned it on pays for nothing: no import, no request.
//
// One cycle: ask codecast what to look at (a list that comes back with every report, and is asked for alone only
// every few minutes), read all of it from GitHub in one gh request (watchedPr.ts), and report what changed. A quiet
// pull request is reported once every 4 minutes so the chip can tell "nothing new" from "this machine is off".
// Failures back off, a rate-limit answer is waited out, and an empty list is asked about only every 5 minutes.

import { lookAt, runGh, type Look, type LookDeps, type WatchProblem, type WatchTarget } from "./watchedPr.js";

export type PollOptions = { siteUrl: string | null; token: string | null; deviceId?: string; log: (line: string) => void };
export type PollDeps = LookDeps & { post: (url: string, body: Record<string, unknown>) => Promise<{ status: number; json: any }> };

type Listed = { id: string; repository: string; number: number; since: number; looked_at: number };
type Sent = { fingerprint: string; at: number };

/** A quiet look is reported at least this often (the server rewrites a row at most every 5 minutes). */
export const HEARTBEAT_MS = 4 * 60_000;
/** How long a list stays good when nothing was reported. */
export const LIST_MS = 5 * 60_000;
export const EMPTY_MS = 5 * 60_000;
const BACKOFF = { first: 60_000, max: 15 * 60_000 } as const;

type State = { list: Listed[] | null; listedAt: number; sent: Map<string, Sent>; blockedUntil: number; failures: number };
const fresh = (): State => ({ list: null, listedAt: 0, sent: new Map(), blockedUntil: 0, failures: 0 });
let state = fresh();
/** For tests: forget everything, as a daemon restart does. */
export const resetPoll = () => { state = fresh(); };

const defaultDeps: PollDeps = {
  run: runGh,
  now: () => Date.now(),
  post: async (url, body) => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    return { status: res.status, json: await res.json().catch(() => null) };
  },
};

const fingerprint = (look: Look): string =>
  look.ok
    ? JSON.stringify([look.read, look.notes.map((n) => [n.kind, n.github_id, n.edited_at ?? 0, n.body.length]), look.truncated])
    : `problem:${look.problem}`;

const reportOf = (target: Listed, look: Look, now: number) =>
  look.ok
    ? { id: target.id, read_at: now, read: look.read, notes: look.notes, ...(look.truncated ? { truncated: true } : {}) }
    : { id: target.id, read_at: now, problem: look.problem };

function fail(now: number, why: string, opts: PollOptions) {
  state.failures += 1;
  const wait = Math.min(BACKOFF.first * 2 ** (state.failures - 1), BACKOFF.max);
  state.blockedUntil = now + wait;
  opts.log(`watched pull requests: ${why}, next try in ${Math.round(wait / 1000)}s`);
}

/** Send reports (maybe none) and take the answer: what each report came to, and the list as it now stands. */
async function exchange(opts: PollOptions, deps: PollDeps, reports: Array<Record<string, unknown>>, now: number): Promise<{ results: Array<{ id: string; result: string }> } | null> {
  let answer: { status: number; json: any };
  try {
    answer = await deps.post(`${opts.siteUrl}/cli/pr/watch`, { api_token: opts.token, ...(reports.length ? { reports } : {}) });
  } catch {
    fail(now, "codecast is not reachable", opts);
    return null;
  }
  if (answer.status !== 200 || !Array.isArray(answer.json?.watch)) {
    fail(now, `codecast answered ${answer.status}`, opts);
    return null;
  }
  state.failures = 0;
  state.list = answer.json.watch as Listed[];
  state.listedAt = now;
  return { results: Array.isArray(answer.json.results) ? answer.json.results : [] };
}

export async function watchedPrTick(opts: PollOptions, deps: PollDeps = defaultDeps): Promise<void> {
  if (!opts.siteUrl || !opts.token) return;
  const now = deps.now();
  if (now < state.blockedUntil) return;

  // The list: kept while it holds something and is young, asked for alone when it is old. An empty list waits longer.
  const age = now - state.listedAt;
  if (!state.list || age >= (state.list.length === 0 ? EMPTY_MS : LIST_MS)) {
    if (!(await exchange(opts, deps, [], now))) return;
  }
  const list = state.list ?? [];
  const live = new Set(list.map((t) => t.id));
  for (const id of state.sent.keys()) if (!live.has(id)) state.sent.delete(id);
  if (list.length === 0) return;

  const targets: WatchTarget[] = list.map((t) => ({ id: t.id, repository: t.repository, number: t.number, since: t.since }));
  const { looks, rateLimited } = await lookAt(targets, deps as LookDeps);

  if (rateLimited) {
    // Say so once on each pull request, then stay quiet until GitHub lets the machine back in.
    const limited = list.filter((t) => state.sent.get(t.id)?.fingerprint !== "problem:rate_limited");
    const sent = await exchange(opts, deps, limited.map((t) => reportOf(t, { ok: false, problem: "rate_limited" }, now)), now);
    if (sent) for (const t of limited) state.sent.set(t.id, { fingerprint: "problem:rate_limited", at: now });
    state.blockedUntil = rateLimited;
    opts.log(`watched pull requests: GitHub is rate limiting, waiting until ${new Date(rateLimited).toISOString()}`);
    return;
  }

  const due: Array<{ target: Listed; look: Look }> = [];
  list.forEach((target, i) => {
    const look = looks.get(i);
    if (!look) return; // gh failed in a way that is not one of the four: try again next minute
    const was = state.sent.get(target.id);
    if (!was || was.fingerprint !== fingerprint(look) || now - was.at >= HEARTBEAT_MS) due.push({ target, look });
  });
  if (due.length === 0) return;

  const sent = await exchange(opts, deps, due.map(({ target, look }) => reportOf(target, look, now)), now);
  if (!sent) return;
  for (const { target, look } of due) {
    const result = sent.results.find((r) => r.id === target.id)?.result;
    if (result === "gone") state.sent.delete(target.id);
    else state.sent.set(target.id, { fingerprint: fingerprint(look), at: now });
  }
  opts.log(`watched pull requests: looked at ${list.length}, reported ${due.length}`);
}

export type { WatchProblem };
