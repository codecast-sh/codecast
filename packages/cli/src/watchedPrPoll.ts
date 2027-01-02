// The daemon's once-a-minute look at the pull requests a person shepherds without the GitHub App
// (docs/architecture/pull-requests.md S7). hostWorkTicks.ts loads this module only when the machine's
// `shepherd_polling` setting is on, so a machine that never turned it on pays for nothing: no import, no request.
//
// One cycle: ask codecast what to look at (a list that comes back with every report, and is asked for alone only
// every few minutes), read it from GitHub ten pull requests to a gh request (watchedPr.ts), and report what changed. A quiet
// pull request is reported once every 9 minutes so the chip can tell "nothing new" from "the machine is off".
// Failures back off, a rate-limit answer is waited out, and an empty list is asked about only every 5 minutes.

import { LOOK_REFRESH_MS, REPORTS_PER_CALL } from "@codecast/shared/contracts/watchedPr";
import { lookAt, runGh, type Look, type LookDeps, type WatchProblem, type WatchTarget } from "./watchedPr.js";

export type PollOptions = { siteUrl: string | null; token: string | null; deviceId?: string; log: (line: string) => void };
export type PollDeps = LookDeps & { post: (url: string, body: Record<string, unknown>) => Promise<{ status: number; json: any }> };

type Listed = { id: string; repository: string; number: number; since: number; looked_at: number };
type Sent = { fingerprint: string; at: number };

/** A quiet look is reported at least this often: just under the time after which the server writes it down. */
export const HEARTBEAT_MS = LOOK_REFRESH_MS - 60_000;
/** How long a list stays good when nothing was reported. */
export const LIST_MS = 5 * 60_000;
export const EMPTY_MS = 5 * 60_000;
const BACKOFF = { first: 60_000, max: 15 * 60_000 } as const;

type State = { list: Listed[] | null; listedAt: number; sent: Map<string, Sent>; blockedUntil: number; failures: number; limited: boolean };
const fresh = (): State => ({ list: null, listedAt: 0, sent: new Map(), blockedUntil: 0, failures: 0, limited: false });
let state = fresh();
let running = false;
/** For tests: forget everything, as a daemon restart does. */
export const resetPoll = () => { state = fresh(); running = false; };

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
    ? JSON.stringify([look.read, look.notes.map((n) => [n.kind, n.github_id, n.edited_at ?? 0, n.body.length])])
    : `problem:${look.problem}`;

/** The time of the look goes as how long ago it was, by this machine's own clock: the server never compares it with another machine's. */
const reportOf = (target: Listed, look: Look, lookedAt: number, sendAt: number) => {
  const read_ago_ms = Math.max(0, sendAt - lookedAt);
  return look.ok
    ? { id: target.id, read_ago_ms, read: look.read, notes: look.notes }
    : { id: target.id, read_ago_ms, problem: look.problem };
};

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
    answer = await deps.post(`${opts.siteUrl}/cli/pr/watch`, { api_token: opts.token, ...(opts.deviceId ? { device_id: opts.deviceId } : {}), ...(reports.length ? { reports } : {}) });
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
  // A cycle slower than a minute is still going when the next is due: the two would share the state, so the second leaves.
  if (running) return;
  running = true;
  try { await cycle(opts, deps); } finally { running = false; }
}

async function cycle(opts: PollOptions, deps: PollDeps): Promise<void> {
  const now = deps.now();
  if (now < state.blockedUntil) {
    // A rate limit can outlast the time after which the card reads a problem as a machine that went off: say it again now and then.
    if (state.limited && state.list?.length) await sayLimited(opts, deps, state.list, now);
    return;
  }
  state.limited = false;

  // The list: kept while it holds something and is young, asked for alone when it is old. An empty list waits longer.
  const age = now - state.listedAt;
  if (!state.list || age >= (state.list.length === 0 ? EMPTY_MS : LIST_MS)) {
    if (!(await exchange(opts, deps, [], now))) return;
  }
  const list = state.list ?? [];
  const live = new Set(list.map((t) => t.id));
  for (const id of state.sent.keys()) if (!live.has(id)) state.sent.delete(id);
  if (list.length === 0) return;

  // As many at a time as one report may hold: each batch is one request to GitHub and at most one report.
  let reported = 0;
  for (let i = 0; i < list.length; i += REPORTS_PER_CALL) {
    const done = await lookAndReport(opts, deps, list.slice(i, i + REPORTS_PER_CALL), now);
    if (done === null) return;
    reported += done;
  }
  if (reported) opts.log(`watched pull requests: looked at ${list.length}, reported ${reported}`);
}

/** Say "rate limited" on each pull request of the list that has not said it lately: once, then again every HEARTBEAT_MS while the wait lasts. */
async function sayLimited(opts: PollOptions, deps: PollDeps, list: Listed[], now: number): Promise<void> {
  const limited = list.filter((t) => { const was = state.sent.get(t.id); return was?.fingerprint !== "problem:rate_limited" || now - was.at >= HEARTBEAT_MS; });
  for (let i = 0; i < limited.length; i += REPORTS_PER_CALL) {
    const batch = limited.slice(i, i + REPORTS_PER_CALL);
    if (!(await exchange(opts, deps, batch.map((t) => reportOf(t, { ok: false, problem: "rate_limited" }, now, deps.now())), now))) break;
    for (const t of batch) state.sent.set(t.id, { fingerprint: "problem:rate_limited", at: now });
  }
}

/** Look at one batch and report what is due. How many were reported, or null when this cycle is over. */
async function lookAndReport(opts: PollOptions, deps: PollDeps, list: Listed[], now: number): Promise<number | null> {
  const targets: WatchTarget[] = list.map((t) => ({ id: t.id, repository: t.repository, number: t.number, since: t.since }));
  // The age of a look counts from here, not from the start of the cycle: an earlier batch may have taken a minute.
  const lookedAt = deps.now();
  const { looks, rateLimited } = await lookAt(targets, deps as LookDeps);

  if (rateLimited) {
    await sayLimited(opts, deps, state.list ?? list, now);
    state.blockedUntil = rateLimited;
    state.limited = true;
    opts.log(`watched pull requests: GitHub is rate limiting, waiting until ${new Date(rateLimited).toISOString()}`);
    return null;
  }

  const due: Array<{ target: Listed; look: Look }> = [];
  list.forEach((target, i) => {
    const look = looks.get(i);
    if (!look) return; // gh failed in a way that is not one of the four: try again next minute
    const was = state.sent.get(target.id);
    if (!was || was.fingerprint !== fingerprint(look) || now - was.at >= HEARTBEAT_MS) due.push({ target, look });
  });
  if (due.length === 0) return 0;

  const sent = await exchange(opts, deps, due.map(({ target, look }) => reportOf(target, look, lookedAt, deps.now())), now);
  if (!sent) return null;
  for (const { target, look } of due) {
    if (look.ok && look.truncated) opts.log(`watched pull requests: ${target.repository}#${target.number} had more new comments than one look reads, the oldest of them were left out`);
    const result = sent.results.find((r) => r.id === target.id)?.result;
    // A look the server took for older than one it holds (or for a row that is gone) was not heard: it is looked at and said again next time.
    if (result === "gone" || result === "stale") state.sent.delete(target.id);
    else state.sent.set(target.id, { fingerprint: fingerprint(look), at: now });
  }
  return due.length;
}

export type { WatchProblem };
