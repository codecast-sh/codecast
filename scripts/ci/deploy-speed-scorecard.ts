#!/usr/bin/env bun
// Is pri-201's done condition holding (pl-1267)? Per day and for the whole window: push to main until our CI pool's
// verdict (p90 within 5 min), CLI release requested to live on codecast's machines (p90 within 10 min), failed sends
// per deploy target (at most 1 in 10), and whether GitHub's CI and CLI release workflows are off. Read-only: pushes
// and workflows come from GitHub (`gh`), verdicts from `cast ci show`, sends from `cast line deploy show`.
//
//   bun scripts/ci/deploy-speed-scorecard.ts --since 7d
//   bun scripts/ci/deploy-speed-scorecard.ts --since 2026-12-24T18:55-05:00 [--until 2026-12-26T10:37-05:00]
//
// Days are New York days. A push, release or send belongs to the day it was made.
import { percentile } from "../../packages/cli/src/bench/stats";
import { mapLimit } from "../../packages/shared/async";
import { actionsRunKey } from "../../packages/shared/contracts/deploys";
import { commitCiState, runnerRowOnMain } from "../../packages/shared/contracts/deployTargets";
import { RUNNER_NAME } from "./release-ci-verdict";

const REPO = "codecast-sh/codecast";
const TZ = "America/New_York";
const MIN = 60_000;
export const VERDICT_MAX = 5 * MIN;
export const RELEASE_MAX = 10 * MIN;
/** The workflows the done condition wants off. */
const WORKFLOWS = ["ci.yml", "cut-cli-release.yml", "finalize-cli-release.yml"];

// ── the rules (deploy-speed-scorecard.test.ts) ───────────────────────────────

/** The times a percentile is read from, ascending: a miss (Infinity) last, and what is still pending (null) left out. */
export const timesOf = (rows: ReadonlyArray<{ ms: number | null }>): number[] => rows.flatMap((r) => (r.ms === null ? [] : [r.ms])).sort((a, b) => a - b);

export type Push = { sha: string; at: number };
/** What `cast ci show <sha> --json` says, the parts read here. */
export type Ci = {
  requests: Array<{ run_kind: string; conclusion: string | null }>;
  runs: Array<{ name: string; kind: string; run_kind: string | null; status: string; conclusion: string | null; updated_at: number; main_verdict_at: number | null }>;
};
/** `ms` is Infinity for a push with no verdict (a miss) and null while one can still come in time. `by`: the push that replaced it. */
export type Timed = Push & { ms: number | null; by: string | null };

/** When the pool judged main at this commit, green or red: its own main run, or the landing run main took as its own. */
export function verdictAt(ci: Ci): number | null {
  const at = ci.runs
    .filter((r) => r.kind === "runner" && r.name === RUNNER_NAME && runnerRowOnMain(r))
    .filter((r) => ["passed", "failed"].includes(commitCiState([{ ...r, at: r.updated_at }])))
    .map((r) => (r.run_kind === "landing" ? r.main_verdict_at! : r.updated_at));
  return at.length ? Math.min(...at) : null;
}

/** The commit whose run took this one's place in the queue, as the pool recorded it. */
export const replacedBy = (ci: Ci): string | null =>
  ci.requests.map((r) => (r.run_kind === "main" ? /^superseded by ([0-9a-f]{7,40})/.exec(r.conclusion ?? "")?.[1] : undefined)).find(Boolean) ?? null;

/** Time each push to its verdict; a replaced push to the verdict of the push that replaced it, however long the chain. */
export async function timePushes(pushes: Push[], read: (sha: string) => Promise<Ci>, now: number): Promise<Timed[]> {
  return mapLimit(pushes, 4, async (push) => {
    let ci = await read(push.sha);
    let by: string | null = null;
    const seen = new Set<string>();
    for (let next; verdictAt(ci) === null && (next = replacedBy(ci)) && !seen.has(next); ) {
      seen.add(next);
      by = next;
      ci = await read(next);
    }
    const at = verdictAt(ci);
    // A landing verdict main took is stamped as the push arrives, a moment either side of GitHub's own time for it.
    // GitHub's time is in whole seconds, so the difference is too.
    const ms = at !== null ? Math.max(0, Math.floor((at - push.at) / 1000) * 1000) : now - push.at > VERDICT_MAX ? Infinity : null;
    return { ...push, ms, by };
  });
}

/** What `cast line deploy show dp-N --json` says, the parts read here. */
export type Send = { short_id: string; repository: string | null; target: string; status: string; created_at: number; live_at: number | null; url: string | null; note: string | null };

/** A send codecast handed to GitHub's workflow names that run as its url; one cut on our machines names latest.json. */
export const cutByGithub = (d: Send) => actionsRunKey(d.url) !== null;

/** Requested to live, for the releases that went live; one still going past the limit is Infinity, before it null. */
export function releaseMs(d: Send, now: number): number | null {
  if (d.status === "live") return (d.live_at ?? Infinity) - d.created_at;
  if (d.status === "failed" || d.status === "cancelled") return null;
  return now - d.created_at > RELEASE_MAX ? Infinity : null;
}

export type Tally = { live: number; failed: number; cancelled: number; superseded: number; open: number };
export function tally(sends: readonly Send[]): Tally {
  const t: Tally = { live: 0, failed: 0, cancelled: 0, superseded: 0, open: 0 };
  for (const d of sends) {
    if (d.status === "live" || d.status === "failed") t[d.status]++;
    else if (d.status === "cancelled") t[/^superseded by /.test(d.note ?? "") ? "superseded" : "cancelled"]++;
    else t.open++;
  }
  return t;
}
/** At most 1 in 10 of the sends that ended live or failed. */
export const failsTooOften = (t: Tally) => t.failed * 10 > t.live + t.failed;

// ── reading ──────────────────────────────────────────────────────────────────

async function run(cmd: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code === 0, out, err: err.trim() };
}

/** Run a read, again on a failure: a number missing a row would be wrong, so the third failure ends the report. */
async function read(cmd: string[], none?: RegExp): Promise<string | null> {
  for (let tries = 1; ; tries++) {
    const r = await run(cmd);
    if (r.ok) return r.out;
    if (none?.test(r.err)) return null;
    if (tries === 3) throw new Error(`${cmd.join(" ")}: ${r.err}`);
    await Bun.sleep(1000 * tries);
  }
}

async function pushesToMain(since: number, until: number, now: number): Promise<Push[]> {
  const age = (now - since) / 86_400_000;
  const period = age < 1 ? "day" : age < 7 ? "week" : age < 28 ? "month" : "quarter";
  const out = (await read(["gh", "api", "--paginate", `repos/${REPO}/activity?ref=refs/heads/main&per_page=100&time_period=${period}`, "--jq", ".[] | [.timestamp, .after] | @tsv"]))!;
  return out.trim().split("\n").filter(Boolean)
    .map((l) => { const [at, sha] = l.split("\t"); return { sha: sha!, at: Date.parse(at!) }; })
    .filter((p) => p.at >= since && p.at < until && !/^0+$/.test(p.sha))
    .sort((a, b) => a.at - b.at);
}

/** There is no list of deploys to ask for, so read ids down from the newest until a whole batch is older than the window. */
async function sendsIn(since: number, until: number): Promise<{ sends: Send[]; unreadable: string[] }> {
  const BATCH = 64;
  const targets = JSON.parse((await read(["cast", "line", "deploy", "targets", "--json"]))!).targets as Array<{ repository: string; history: Array<{ short_id: string }> }>;
  const newest = Math.max(...targets.filter((t) => t.repository === REPO).flatMap((t) => t.history.map((d) => Number(d.short_id.slice(3)))));
  if (!Number.isFinite(newest)) throw new Error(`cast line deploy targets names no deploy of ${REPO}: run this in its checkout`);
  const sends: Send[] = [];
  const unreadable: string[] = [];
  for (let top = newest; top > 0; top -= BATCH) {
    const ids = Array.from({ length: Math.min(BATCH, top) }, (_, i) => `dp-${top - i}`);
    const rows = await mapLimit(ids, 8, async (id) => {
      const out = await read(["cast", "line", "deploy", "show", id, "--json"], /^No deploy /m);
      if (out === null) unreadable.push(id);
      return out === null ? null : (JSON.parse(out) as Send);
    });
    const got = rows.filter((d): d is Send => !!d);
    sends.push(...got.filter((d) => d.repository === REPO && d.created_at >= since && d.created_at < until));
    if (got.length && got.every((d) => d.created_at < since)) break;
  }
  return { sends: sends.sort((a, b) => a.created_at - b.created_at), unreadable };
}

async function workflows(since: number, until: number) {
  const list = JSON.parse((await read(["gh", "workflow", "list", "--all", "-R", REPO, "--json", "name,path,state"]))!) as Array<{ name: string; path: string; state: string }>;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 19) + "Z";
  return Promise.all(WORKFLOWS.map(async (file) => {
    const w = list.find((x) => x.path.endsWith(`/${file}`));
    if (!w) return { name: file, off: true, state: "deleted", runs: 0 };
    const runs = Number(await read(["gh", "api", `repos/${REPO}/actions/workflows/${file}/runs?per_page=1&created=${iso(since)}..${iso(until)}`, "--jq", ".total_count"]));
    return { name: w.name, off: w.state !== "active", state: w.state, runs };
  }));
}

// ── printing ─────────────────────────────────────────────────────────────────

const dayOf = (t: number) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "2-digit" }).format(t);
const when = (t: number) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(t);
/** One row's time to the hundredth, so 5.04 never reads as the limit itself. */
const exact = (ms: number) => `${(ms / MIN).toFixed(2)} min`;
const mins = (ms: number | null) => (ms === null ? "-" : ms === Infinity ? "none" : (ms / MIN).toFixed(1));
const table = (rows: string[][]) => {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => `  ${r.map((c, i) => (i ? c.padStart(w[i]!) : c.padEnd(w[i]!))).join("  ")}`.trimEnd());
};
const held = (ok: boolean | null) => (ok === null ? "NO DATA" : ok ? "HOLDS" : "DOES NOT HOLD");

function report(o: { since: number; until: number; now: number; pushes: Timed[]; sends: Send[]; unreadable: string[]; flows: Awaited<ReturnType<typeof workflows>> }): string {
  const { pushes, sends, now } = o;
  const days = [...new Set([...pushes.map((p) => p.at), ...sends.map((d) => d.created_at)].sort((a, b) => a - b).map(dayOf))];
  const perDay = <T>(rows: T[], at: (r: T) => number, cells: (rows: T[]) => string[]) =>
    [...days.map((d) => [d, ...cells(rows.filter((r) => dayOf(at(r)) === d))]), ["window", ...cells(rows)]];

  const verdictP90 = percentile(timesOf(pushes), 0.9);
  const late = pushes.filter((p) => p.ms !== null && p.ms > VERDICT_MAX);

  const releases = sends.filter((d) => d.target === "cli").map((d) => ({ d, ms: releaseMs(d, now) }));
  const releaseP90 = percentile(timesOf(releases), 0.9);
  const slow = releases.filter((r) => r.ms !== null && r.ms > RELEASE_MAX);
  const github = releases.filter((r) => cutByGithub(r.d));

  const targets = [...new Set(sends.map((d) => d.target))].sort();
  const cell = (rows: Send[], target: string) => { const t = tally(rows.filter((d) => d.target === target)); return `${t.failed} of ${t.live + t.failed}${failsTooOften(t) ? " !" : ""}`; };
  const over = targets.filter((t) => failsTooOften(tally(sends.filter((d) => d.target === t))));
  const failed = sends.filter((d) => d.status === "failed");

  return [
    `Deploy speed scorecard, ${REPO} main, ${when(o.since)} to ${when(o.until)} (minutes; days in New York)`,
    "",
    `1. Push to main until the pool's verdict, p90 within 5 min: ${held(verdictP90 === null ? null : verdictP90 <= VERDICT_MAX)}`,
    ...table([["", "pushes", "p50", "p90", "over 5", "no verdict", "replaced", "pending"], ...perDay(pushes, (p) => p.at, (r) => [
      String(r.length), mins(percentile(timesOf(r), 0.5)), mins(percentile(timesOf(r), 0.9)), String(r.filter((p) => p.ms !== null && p.ms > VERDICT_MAX).length),
      String(r.filter((p) => p.ms === Infinity).length), String(r.filter((p) => p.by).length), String(r.filter((p) => p.ms === null).length),
    ])]),
    ...late.map((p) => `  over 5: ${p.sha.slice(0, 10)}  ${when(p.at)}  ${p.ms === Infinity ? "no verdict" : exact(p.ms!)}${p.by ? ` (replaced by ${p.by.slice(0, 10)})` : ""}`),
    "",
    `2. CLI release from requested to live, p90 within 10 min, none cut by GitHub: ${held(releaseP90 === null ? null : releaseP90 <= RELEASE_MAX && !github.length)}`,
    ...table([["", "live", "p50", "p90", "longest", "over 10", "by GitHub"], ...perDay(releases, (r) => r.d.created_at, (r) => [
      String(r.filter((x) => x.d.status === "live").length), mins(percentile(timesOf(r), 0.5)), mins(percentile(timesOf(r), 0.9)), mins(percentile(timesOf(r), 1)),
      String(r.filter((x) => x.ms !== null && x.ms > RELEASE_MAX).length), String(r.filter((x) => cutByGithub(x.d)).length),
    ])]),
    ...slow.map((r) => `  over 10: ${r.d.short_id}  ${when(r.d.created_at)}  ${r.ms === Infinity ? `not live yet (${r.d.status})` : exact(r.ms!)}`),
    ...github.map((r) => `  cut by GitHub: ${r.d.short_id}  ${when(r.d.created_at)}  ${r.d.status}`),
    "",
    `3. Failed sends of all that ended live or failed, at most 1 in 10 per target (! is over): ${held(targets.length ? !over.length : null)}`,
    ...table([["", ...targets], ...perDay(sends, (d) => d.created_at, (r) => targets.map((t) => cell(r, t)))]),
    ...targets.map((t) => [t, tally(sends.filter((d) => d.target === t))] as const).filter(([, t]) => t.cancelled + t.superseded + t.open > 0)
      .map(([name, t]) => `  not counted: ${name} ${t.superseded} superseded, ${t.cancelled} cancelled, ${t.open} still going`),
    ...failed.map((d) => `  failed: ${d.short_id}  ${d.target}  ${when(d.created_at)}  ${(d.note ?? "").split("\n")[0]!.replace(/\s+/g, " ").slice(0, 110)}`),
    ...(o.unreadable.length ? [`  ${o.unreadable.length} deploy ids could not be read (another workspace's, or none): ${o.unreadable.join(", ")}`] : []),
    "",
    `4. GitHub's CI and CLI release workflows off: ${held(o.flows.every((w) => w.off))}`,
    ...o.flows.map((w) => `  ${w.off ? "off" : "ON "}  ${w.name} (${w.state} now, ${w.runs} runs in the window)`),
  ].join("\n");
}

function timeArg(name: string, now: number): number | null {
  const i = process.argv.indexOf(name);
  if (i < 0) return null;
  const v = process.argv[i + 1] ?? "";
  const ago = /^(\d+)([dh])$/.exec(v);
  if (ago) return now - Number(ago[1]) * (ago[2] === "d" ? 24 : 1) * 60 * MIN;
  const at = /(Z|[+-]\d\d:\d\d)$/.test(v) ? Date.parse(v) : NaN;
  if (Number.isNaN(at)) throw new Error(`${name} takes 7d, 36h, or a time with its offset (2026-12-24T18:55-05:00)`);
  return at;
}

if (import.meta.main) {
  const now = Date.now();
  const since = timeArg("--since", now);
  if (since === null) throw new Error("Say where the window starts: --since 7d, or --since 2026-12-24T18:55-05:00");
  const until = timeArg("--until", now) ?? now;
  const reads = new Map<string, Promise<Ci>>();
  const ci = (sha: string) => {
    if (!reads.has(sha)) reads.set(sha, read(["cast", "ci", "show", sha, "--repo", REPO, "--json"]).then((out) => JSON.parse(out!) as Ci));
    return reads.get(sha)!;
  };
  const [pushes, { sends, unreadable }, flows] = await Promise.all([pushesToMain(since, until, now).then((p) => timePushes(p, ci, now)), sendsIn(since, until), workflows(since, until)]);
  console.log(report({ since, until, now, pushes, sends, unreadable, flows }));
}
