// The change flow's Verdicts station (flows.md FL4): `cast flow verdicts`
// says where a round's CI and review send the run. CI's verdict is ci.json,
// which a command station wrote on the run's machine. The reviewer's verdict
// is what its session pinned, passed in by the graph, and it counts only when
// it carries this round's nonce from pr.json and names the head CI judged, or
// one the run's own stations rebased into it: a file any process could write,
// the change's own author included, never counts, and neither does a pin from
// an earlier round or on a head pushed since. A round that pushed the head a
// reviewer already said ship on asks no reviewer: the PR station carries that
// ship into pr.json (`reviewed`) from what the server recorded in this attempt,
// and it stands for the round only while the server still holds it, as Merge
// requires. Only green CI on the pushed head and an accepted `ship` merge;
// what only the machine can fix runs again once in the round; the rest goes
// back to the session, never on to Merge. A change that edits CI goes to a
// person, unless a person already let this edit merge in this attempt.
import * as fs from "node:fs";
import * as path from "node:path";
import type { MergeProof } from "./prStation.js";
import { chainBetween } from "./rebaseRecord.js";

/**
 * The edit to CI a person let merge, kept across rounds ({run_id, ci_edit, ci_edit_files, head_sha}: the run, ci.json's
 * digests and the head CI judged; the PR station's ROUND_FILES leave it): Merge writes it once the server cleared a
 * merge of a CI edit on a person's Ship, and Verdicts asks no person again for that edit while the server still holds
 * that answer for the run's attempt: the same CI files, or a head the run's own rebases made from the approved one,
 * whose CI files differ only by main's edits. Only this run's record counts: a later run on the same task shares the
 * run directory.
 */
export const CI_APPROVAL_FILE = "ci-approved.json";

export type Verdicts = {
  /** CI and the review as the run card shows them. */
  ci: "green" | "red" | "blocked_by_main" | "timed_out";
  review: "ship" | "changes" | "rejected" | "missing" | "stale";
  next: "merge" | "brief" | "rejected" | "rerun_ci" | "rerun_review" | "no_ci" | "wait_main" | "decide" | "conflict" | "new_round";
  /** Why, in words a session or a stop message can carry. */
  why: string;
  /** ci.json with only the failures the change causes, the first of them cut short (the whole report is ci.json). */
  ci_result: Record<string, any> | null;
  /** The review as accepted for this round, null when none was; `reused` when it is the reviewer's ship from an earlier round on this head. */
  review_result: Record<string, any> | null;
  /**
   * Whether a brief asks the session to change its code: CI judged the pushed head red with anything not every failure
   * main also has (failures it names nobody, too), or this round's reviewer asked for changes beyond low and nit
   * findings. Only such a brief spends one of the session's rounds (change.cast); one only for a review that never
   * arrived, or for small findings on a change CI passed, does not.
   */
  fix: boolean;
  /**
   * With `decide`, the CI-edit card's question, then its context: the CI files the change edits, and on a second ask in
   * the run why it asks again (which files changed since a person let the edit merge, with ciDiff's diff), so the card
   * never asks the same question twice without saying why.
   */
  card?: string;
};

/** How CI paths differ between the head a person approved and this one, main's edits included: `git diff <from> <to> -- <files>`, or null. */
export type CiDiff = (from: string, to: string, files: string[]) => string | null;
/** The diff a card shows stays readable on a phone and inside the station's output cap. */
const CARD_DIFF_CAP = 2500;

const REVIEW_VERDICTS = ["ship", "changes", "rejected"];
/** Each machine step runs once more per round before the round gives up on it. */
const RERUNS = 1;
/** The CI station's own entry in `failing`: it timed out, or could not judge. That is the machine's, never the change's. */
const STATION_JOB = "ci-station";
// What the station prints stays small: the brief shows these many failures, each excerpt cut, and the why cut.
const SHOWN_FAILURES = 10;
const EXCERPT_CAP = 600;
const WHY_CAP = 2000;

function parse(text: string | undefined): Record<string, any> | null {
  try {
    const v = JSON.parse(text ?? "");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
const readJson = (file: string) => parse(fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined);
const words = (list: unknown[]) => list.map((f) => (typeof f === "string" ? f : JSON.stringify(f))).join("; ");
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
/** A finding line starts with its severity (templates/line/review.md): blocker, high, medium, low or nit. */
const SMALL_FINDING = /^\s*(low|nit)\b/i;

/**
 * The heads a review of the head CI judged speaks for: that head, and every head the run's own stations rebased it
 * from this round (pr.json's `rebases`, {from, to}, recorded when Merge rebased for a retest or the change went onto a
 * green main). A head anyone else pushed is in no such chain.
 */
export function reviewedHeads(ciHead: unknown, rebases: unknown): Set<string> {
  const heads = new Set<string>();
  const chain = Array.isArray(rebases) ? (rebases as Array<{ from?: unknown; to?: unknown }>) : [];
  for (let h = typeof ciHead === "string" ? ciHead : ""; h && !heads.has(h); ) {
    heads.add(h);
    const step = chain.find((r) => r.to === h);
    h = typeof step?.from === "string" ? step.from : "";
  }
  return heads;
}

/** Why a reviewer's pin is not this round's verdict on the change CI judged, or null when it is. */
function reviewProblem(pin: Record<string, any> | null, round: unknown, heads: Set<string>): string | null {
  if (!pin) return "the reviewer pinned no verdict";
  if (!round || pin.round !== round) return "the reviewer's verdict is not this round's";
  if (typeof pin.head_sha !== "string" || !heads.has(pin.head_sha)) return `the reviewer's verdict is for ${String(pin.head_sha ?? "no commit").slice(0, 10)}, not the head CI judged`;
  if (!REVIEW_VERDICTS.includes(pin.verdict)) return `the reviewer's verdict "${String(pin.verdict ?? "")}" is not ship, changes or rejected`;
  return null;
}

/**
 * Decide, and leave the run's directory saying so: pr.json counts the round's reruns, and review.json holds the
 * accepted review (the one Merge reads), or nothing when no review was accepted. `proof` is what the server holds for
 * the run's attempt: a carried review counts only when it is the reviewer's ship the server recorded on that head.
 */
/**
 * Whether Verdicts needs what the server holds for the run's attempt: for a ship the PR station carried (pr.json's
 * `reviewed`), and for a change to CI, whose card a person's earlier Ship of the same edit spares (`ci_shipped`).
 */
export function needsProof(dir: string): boolean {
  return !!readJson(path.join(dir, "pr.json"))?.reviewed || readJson(path.join(dir, "ci.json"))?.ci_changed === true;
}

/** `runId`: the run whose station this is, whose CI approval alone counts; `ciDiff`: the diff a second CI card shows. */
export function changeVerdicts(dir: string, reviewPin: string | undefined, originHead?: string | null, proof?: MergeProof | null, opts: { runId?: string | null; ciDiff?: CiDiff } = {}): Verdicts {
  const prFile = path.join(dir, "pr.json");
  const pr = readJson(prFile);
  const done = (v: Omit<Verdicts, "why" | "fix"> & { why: string }): Verdicts => ({ ...v, why: v.why.slice(0, WHY_CAP), fix: v.next === "brief" && fix });
  const ci = readJson(path.join(dir, "ci.json"));
  const heads = reviewedHeads(ci?.head_sha, pr?.rebases);
  // A reviewer's pin with this round's nonce comes first. Without one, the ship the PR station carried stands, only
  // while the server still records that ship on that head in this attempt and CI judged a head it speaks for.
  const pin = parse(reviewPin);
  const pinProblem = reviewProblem(pin, pr?.round, heads);
  const carried = pr?.reviewed?.verdict === "ship" && typeof pr.reviewed.head_sha === "string" ? pr.reviewed.head_sha as string : null;
  const reused = pinProblem && carried && heads.has(carried) && proof?.review?.verdict === "ship" && proof.review.head_sha === carried;
  const review = !pinProblem
    ? { verdict: pin!.verdict, findings: Array.isArray(pin!.findings) ? pin!.findings : [], round: pin!.round, head_sha: pin!.head_sha }
    : reused ? { verdict: "ship", findings: [], head_sha: carried, reused: true } : null;
  const problem = review ? null : carried ? `the ship carried for ${carried.slice(0, 10)} is not one the server holds on the head CI judged in this attempt, and ${pinProblem}` : pinProblem;
  const reviewFile = path.join(dir, "review.json");
  if (review) fs.writeFileSync(reviewFile, JSON.stringify(review, null, 2) + "\n");
  else fs.rmSync(reviewFile, { force: true });

  const rerun = (key: "ci_reruns" | "review_reruns") => {
    const used = Number(pr?.[key] ?? 0);
    if (!pr || used >= RERUNS) return false;
    fs.writeFileSync(prFile, JSON.stringify({ ...pr, [key]: used + 1 }, null, 2) + "\n");
    return true;
  };

  const failing: Array<Record<string, any>> = Array.isArray(ci?.failing) ? ci!.failing : [];
  const station = failing.filter((f) => f?.job === STATION_JOB);
  const real = failing.filter((f) => f?.job !== STATION_JOB);
  const pending: string[] = Array.isArray(ci?.pending) ? ci!.pending : [];
  const notStarted: string[] = Array.isArray(ci?.not_started) ? ci!.not_started : [];
  const running = pending.filter((p) => !notStarted.includes(p));
  const unjudged: Array<Record<string, any>> = Array.isArray(ci?.unjudged) ? ci!.unjudged : [];
  const pushed = String(pr?.head_sha ?? "unknown").slice(0, 10);
  const stationSaid = (f: Record<string, any>) => [f.assertion, f.excerpt].filter((s) => typeof s === "string" && s).join(": ") || "no reason";
  // GitHub runs no CI on a pull request that conflicts with its base: the station says so, and only the session can fix it.
  const conflict = station.find((f) => /merge conflict/i.test(stationSaid(f)));
  // What only the machine can fix: CI that never answered, answered for another head, or could not judge.
  const machine = !ci ? "CI left no ci.json"
    : !pr?.head_sha || !ci.head_sha ? `CI never reported on the pushed head ${pushed}${station.length ? `: ${station.map(stationSaid).join("; ")}` : ""}`
    : ci.head_sha !== pr.head_sha ? `CI reported on ${String(ci.head_sha).slice(0, 10)}, not on the pushed head ${pushed}`
    : ci.timed_out === true && !running.length && notStarted.length ? `CI never started on ${pushed}: ${notStarted.join(", ")} never started`
    : ci.timed_out === true ? `CI did not finish${running.length ? `: ${running.join(", ")} still running` : ""}${notStarted.length ? `, and ${notStarted.join(", ")} never started` : ""}`
    : station.length ? `the CI station could not judge: ${station.map(stationSaid).join("; ")}`
    : null;
  const passing = !!ci && !machine && !real.length && ci.green === true;
  // CI that judged the pushed head red asks for a fix unless every failure is main's; one naming no failure counts too.
  const ciAsks = !!ci && ci.head_sha === pr?.head_sha && !passing && (!machine || real.length > 0) && !(ci.blocked_by_main === true && !real.length);
  // Only low and nit findings on a change CI passed: the session fixes them, and the round costs none of its three.
  const small = passing && review?.verdict === "changes" && review.findings.length > 0 && review.findings.every((f: unknown) => typeof f === "string" && SMALL_FINDING.test(f));
  const fix = ciAsks || (review?.verdict === "changes" && !small);
  const said = {
    ci: (machine && !conflict ? "timed_out" : passing ? "green" : ci?.blocked_by_main === true ? "blocked_by_main" : "red") as Verdicts["ci"],
    review: (review ? review.verdict : pin || carried ? "stale" : "missing") as Verdicts["review"],
    ci_result: ci ? briefed(ci, real, unjudged) : null,
    review_result: review,
  };

  // Someone pushed to the branch after this round's push: whatever CI and the reviewer said was about another head.
  if (originHead && pr?.head_sha && originHead !== pr.head_sha) {
    return done({ ...said, next: "new_round", why: `the branch moved to ${originHead.slice(0, 10)} after this round pushed ${String(pr.head_sha).slice(0, 10)}` });
  }
  if (review?.verdict === "rejected") return done({ ...said, next: "rejected", why: words(review.findings) || "the reviewer gave no reasons" });
  // The station's "Rebase it and push" is not the session's to do: the brief says how the run takes its fix.
  if (conflict && ci?.head_sha === pr?.head_sha) return done({ ...said, next: "conflict", why: stationSaid(conflict).replace(/\s*Rebase it and push\.\s*$/, "") });
  if (machine) {
    if (rerun("ci_reruns")) return done({ ...said, next: "rerun_ci", why: machine });
    // Out of reruns: failures the change causes, judged on the pushed head beside the station's own, go to the session.
    const judged = !!ci && ci.head_sha === pr?.head_sha;
    if (!real.length || !judged) return done({ ...said, next: "no_ci", why: machine });
  }
  // Every failure is main's, or one main's CI never judged: nothing in them is known to be the change's to fix, so the
  // run waits for main, unless the reviewer gave the session something to do meanwhile.
  if (!passing && !machine && ci!.blocked_by_main === true && review?.verdict !== "changes") {
    const onMain = Array.isArray(ci?.preexisting) ? ci!.preexisting.length : 0;
    const why = !unjudged.length ? `every CI failure also fails on main (${onMain})`
      : !onMain ? `main's CI had no verdict on any of CI's failures (${unjudged.length}), so they may be main's`
      : `every CI failure also fails on main (${onMain}) or is one main's CI had no verdict on (${unjudged.length})`;
    return done({ ...said, next: "wait_main", why });
  }
  // CI cannot vouch for a change to CI itself: green, and the reviewer says ship, a person decides, once for each edit
  // to CI in the attempt. Merge records the edit a person let merge (CI_APPROVAL_FILE); while the server still holds
  // that person's answer, a later round needs no second one when its CI files are the same, or when the server's
  // record of the run's rebases leads from the approved head to this one: then only main's edits came in, which Merge
  // proves link by link before it merges. A card that does come back says what changed (ciCard).
  if (passing && ci!.ci_changed === true && review?.verdict === "ship") {
    const record = readJson(path.join(dir, CI_APPROVAL_FILE));
    const approved = record && opts.runId && record.run_id === opts.runId ? record : null;
    const same = typeof ci!.ci_edit === "string" && approved?.ci_edit === ci!.ci_edit;
    const rebased = typeof approved?.head_sha === "string" && typeof ci!.head_sha === "string" && !!chainBetween(proof?.rebases ?? [], approved.head_sha, ci!.head_sha);
    if ((same || rebased) && proof?.ci_shipped === true) {
      return done({ ...said, next: "merge", why: same
        ? "CI is green on the pushed head, the reviewer said ship, and a person already let this same edit to CI merge"
        : "CI is green on the pushed head, the reviewer said ship, and a person let this edit to CI merge before main's edits were rebased in" });
    }
    return done({ ...said, next: "decide", why: "This change edits CI, so CI can't vouch for it", card: ciCard(ci!, approved, !approved && !!record && record.run_id === undefined, opts.ciDiff) });
  }

  const back: string[] = [];
  if (!passing) {
    const causes = real.length || !unjudged.length ? `${plural(real.length, "failure")} this change causes` : "";
    const maybe = unjudged.length ? `${plural(unjudged.length, "failure")} main's CI had no verdict on, so ${unjudged.length === 1 ? "it" : "they"} may be main's` : "";
    back.push(`CI is red: ${[causes, maybe].filter(Boolean).join(", and ")}`);
  }
  if (problem) {
    // A review that never arrived is the machine's to ask again, as long as CI leaves the session nothing to fix.
    if (!back.length && rerun("review_reruns")) return done({ ...said, next: "rerun_review", why: problem });
    back.push(problem);
  } else if (review!.verdict === "changes") back.push(`the reviewer asked for ${small ? "small fixes (low or nit; this round costs none of the three)" : "changes"}${review!.findings.length ? `: ${words(review!.findings)}` : ""}`);
  if (back.length || ci!.green !== true) return done({ ...said, next: "brief", why: back.join("; ") || "CI is not green" });
  return done({ ...said, next: "merge", why: "CI is green on the pushed head and the reviewer said ship" });
}

/**
 * The CI-edit card: its question, and as context the CI files it edits. Asked again in the run, it says why: the same
 * edit a person let merge earlier in this run (a new attempt, a resume among them, needs the server to hold its own answer), a
 * record from an older cast that names no run, or the CI files that changed since the head the person approved, with
 * their diff between the two heads (main's edits included, which a rebase brings in).
 */
function ciCard(ci: Record<string, any>, approved: Record<string, any> | null, olderRecord: boolean, ciDiff?: CiDiff): string {
  const now: Record<string, string> = ci.ci_edit_files && typeof ci.ci_edit_files === "object" ? ci.ci_edit_files : {};
  const then: Record<string, string> | null = approved?.ci_edit_files && typeof approved.ci_edit_files === "object" ? approved.ci_edit_files : null;
  const files = Object.keys(now).sort();
  const edits = files.length ? `CI files it edits: ${files.join(", ")}.` : null;
  const ask = (...why: Array<string | null>) => ["This change edits CI: merge it?", ...why, edits].filter(Boolean).join("\n");
  if (olderRecord) return ask("An approval of its CI edit was recorded in an older format, so it is asked again.");
  if (!approved) return ask();
  if (typeof ci.ci_edit === "string" && approved.ci_edit === ci.ci_edit) return ask("A person let this same edit merge earlier in this run, and this attempt asks again.");
  if (typeof ci.ci_edit !== "string" || !then) return ask("What the change does to CI could not be read in full, so a person's earlier approval cannot stand for it.");
  const from = typeof approved.head_sha === "string" ? approved.head_sha : null;
  const changed = [...new Set([...files, ...Object.keys(then)])].sort().filter((f) => now[f] !== then[f]);
  const at = from ? ` at ${from.slice(0, 10)}` : "";
  let diff = from && typeof ci.head_sha === "string" && changed.length ? ciDiff?.(from, ci.head_sha, changed)?.trim() ?? "" : "";
  if (diff.length > CARD_DIFF_CAP) diff = `${diff.slice(0, CARD_DIFF_CAP)}\n… cut short: \`git diff ${from!.slice(0, 10)} ${String(ci.head_sha).slice(0, 10)} -- ${changed.join(" ")}\` has the rest`;
  // The diff is the change author's text: a fence longer than any backtick run in it, so no line of it closes the
  // fence and reads as the card's own words.
  const fence = "`".repeat(Math.max(3, ...[...diff.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const unread = from && changed.length && !diff ? "How they changed could not be read here; the files above changed." : null;
  return [
    "This change's CI files changed since a person let it merge: merge it?",
    `Changed since the approved head${at}: ${changed.join(", ")}.`,
    diff ? `How they changed between the two heads, main's edits included:\n${fence}diff\n${diff}\n${fence}` : unread,
    edits,
  ].filter(Boolean).join("\n");
}

/**
 * ci.json as the brief shows it inline, small enough for the station's output (the runner keeps a node's JSON only up
 * to 64KB): the change's own failures, the first ones only and each excerpt cut, with how many there are. The whole
 * report stays in ci.json in the run's directory.
 */
function briefed(ci: Record<string, any>, real: Array<Record<string, any>>, unjudged: Array<Record<string, any>>): Record<string, any> {
  const cut = (list: unknown) => (Array.isArray(list) ? list : []).slice(0, SHOWN_FAILURES).map((f: any) => ({ ...f, excerpt: typeof f?.excerpt === "string" ? f.excerpt.slice(0, EXCERPT_CAP) : f?.excerpt }));
  return { ...ci, failing: cut(real), failing_count: real.length, preexisting: cut(ci.preexisting), unjudged: cut(unjudged) };
}
