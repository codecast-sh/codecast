// The gallery's busy day: one repository with five deploy targets, a merge line seven deep and something at every stage,
// the size a working team's changes page is. Each change is one of the samples (./world) under a name, a session and a time
// of its own, so its state is a state the tests hold.
import type { CodeChangeDetail, CodeChangeRun, CodeChangeStanding } from "@codecast/shared/contracts/codeChange";
import type { ShipPulseRun } from "@codecast/shared/contracts/shipStatus";
import type { AcmeAnswers } from "../../lib/acmeWorld/convexStub";
import { PEOPLE, TEAM_ID, WORKSPACE, cid } from "../../lib/acmeWorld/world";
import { splitCodeChange } from "../../lib/changes/record";
import { target } from "../../test-helpers/changeStates";
import { CHANGES, answersFor, runRow, shaOf } from "./world";
import { shortOf } from "./catalogue";

const MIN = 60_000, HOUR = 60 * MIN;
const NOW = Date.now();
const REPO = "acme/app";
const people = Object.values(PEOPLE);

/** `like`: the sample whose state it is in. `turn`: its place in the merge line. `to`: where its landing goes. `life`: what its session shows. */
type Busy = { like: string; title: string; session: string; ago: number; turn?: number; to?: Record<string, "live" | "going_out" | "waiting" | "failed">; life?: "stalled" | "limit" };
const BUSY: ReadonlyArray<Busy> = [
  { like: "your_card", title: "Charge late fees after five days", session: "Late fees on overdue invoices", ago: 12 },
  { like: "stopped_alone", title: "Refuse a card whose postcode does not match", session: "Card checks at signup", ago: 95 },
  { like: "checking", title: "Resend a receipt from the customer's page", session: "Receipts people ask for again", ago: 74, life: "stalled" },
  { like: "deploying", title: "An invoice opened on a phone fits the screen without sideways scrolling", session: "Invoices on small screens", ago: 3, to: { web: "going_out", mobile: "going_out" } },
  { like: "deploying", title: "Payout dates follow the account's own time zone everywhere they are shown", session: "Payout dates off by a day", ago: 6, to: { backend: "live", web: "going_out", cli: "going_out" } },
  { like: "deploy_queued", title: "Say why a refund was refused", session: "Refund errors in plain words", ago: 9, to: { backend: "live", mobile: "waiting", cli: "waiting" } },
  { like: "landing", title: "A webhook that fails twice waits longer before the third try", session: "Webhook retries", ago: 11, turn: 1 },
  { like: "in_line", title: "Statements over 50 MB upload in parts", session: "Large statement uploads", ago: 24, turn: 2 },
  { like: "in_line", title: "Search finds an invoice by the last four digits of its card", session: "Search by card number", ago: 21, turn: 3 },
  { like: "in_line", title: "Merging two customers keeps both of their notes", session: "Customer merge loses notes", ago: 33, turn: 4 },
  { like: "in_line", title: "The export button sits beside the filters it exports", session: "Export and filters", ago: 16, turn: 5 },
  { like: "in_line", title: "One slow report no longer holds up every other page that reads the same account", session: "Slow reports", ago: 41, turn: 6 },
  { like: "in_line", title: "Show tax on its own line in receipts", session: "Receipts people ask for again", ago: 8, turn: 7 },
  { like: "reviewing", title: "Remember the sort order on the customers list", session: "Customers list polish", ago: 7 },
  { like: "reviewing", title: "Weekly payouts skip bank holidays", session: "Payout schedules", ago: 13 },
  { like: "checking", title: "Round totals the way the bank does", session: "Statement totals", ago: 2 },
  { like: "fixing", title: "A revoked key stops working within a second", session: "Key revocation", ago: 18 },
  { like: "checking", title: "Name the key in every limit error", session: "Limit errors", ago: 27, life: "limit" },
  { like: "between_turns", title: "Keep the date filter when you open an invoice", session: "Filters that forget", ago: 15 },
  { like: "live", title: "Keep pinned customers at the top when the list is sorted", session: "Customers list polish", ago: 34, to: { web: "live" } },
  { like: "live", title: "Close the menu on a second press", session: "Menus that stay open", ago: 52, to: { web: "live", mobile: "live" } },
  { like: "live", title: "Count a merged account once in the monthly total", session: "Monthly totals", ago: 70, to: { backend: "live" } },
  { like: "live", title: "Warn before a draft rule is thrown away", session: "Rule editor", ago: 96, to: { web: "live", desktop: "live" } },
  { like: "live", title: "Answer a repeated refund with the first one", session: "Refunds sent twice", ago: 130, to: { backend: "live", cli: "live" } },
];

const like = (key: string): CodeChangeDetail => CHANGES.find((c) => c.short_id === shortOf(key))!;
const DEPLOY: Record<string, { id: string; ago: number }> = { backend: { id: "dp-3107", ago: 3 }, web: { id: "dp-3109", ago: 1 }, cli: { id: "dp-3110", ago: 2 }, mobile: { id: "dp-3108", ago: 4 }, desktop: { id: "dp-3061", ago: 1_260 } };

const ALL = BUSY.map((x, i) => {
  const from = like(x.like), key = `busy${i}`, sha = shaOf(key);
  const at = NOW - x.ago * MIN, who = people[i % people.length]!;
  const session = { conversation_id: cid(`busyses${x.session.replace(/\W/g, "").toLowerCase()}`), short_id: `jx7${shaOf(x.session).slice(0, 4)}`, title: x.session };
  const moved = at - (from.updated_at ?? at);
  const near = <T,>(v: T): T => JSON.parse(JSON.stringify(v), (_, n) => (typeof n === "number" && n > NOW - 90 * 24 * HOUR && n < NOW + HOUR ? n + moved : typeof n === "string" && from.landed_sha && n === from.landed_sha ? sha : n)) as T;
  const c = near(from);
  const ref = (t: string, status: string) => ({ short_id: DEPLOY[t]!.id, status, at: status === "live" ? at : NOW - DEPLOY[t]!.ago * MIN, sha });
  const targets = Object.entries(x.to ?? {}).map(([t, state]) => ({ target: t, state, deploy: state === "waiting" ? null : ref(t, state === "live" ? "live" : "running"), now: null }));
  const runs = (c.runs as CodeChangeRun[]).filter((r) => !("private" in r)).map((r) => ({
    ...r, _id: cid(`busyrun${10 + i}`),
    ...(x.turn ? { lease_place: { ...(r.lease_place as object), holds: x.turn === 1, position: x.turn, since: at } } : {}),
    ...(r.waiting_on_session ? { waiting_on_session: { ...r.waiting_on_session, conversation_id: session.conversation_id } } : {}),
  })) as CodeChangeRun[];
  const detail = {
    ...c, _id: cid(`busychange${10 + i}`), short_id: `chg-${1500 + i}`, title: x.title, repository: c.started_at || c.landed_at ? REPO : undefined, branch: x.title.toLowerCase().split(" ").slice(0, 3).join("-"), task: null, task_id: undefined,
    user_id: who._id, owner: who.name, writer: session, writers: c.started_at ? [{ ...session, state: "idle", paths: [], path_count: 0, created_at: at }] : [], runs, pr: null, pr_number: undefined, updated_at: at,
    ...(c.landed_at ? { landed_at: at, landed_sha: sha, landed_shas: [sha], reach: { state: targets.some((t) => t.state !== "live") ? "going_out" : "live", sha, targets }, reach_read: "read", deploys: true } : {}),
  } as unknown as CodeChangeDetail;
  return { x, c: detail, session };
});

const rows = ALL.map(({ c }) => splitCodeChange(c, undefined, NOW).row);
const standing = ALL.map(({ c }): CodeChangeStanding => (c.landed_at ? { change_id: c._id, writers: c.writers, reach: c.reach, reach_read: c.reach_read, deploys: c.deploys } : { change_id: c._id, writers: c.writers, run: c.runs[0] ?? null }) as CodeChangeStanding);
const runs = ALL.flatMap(({ c }) => (c.landed_at ? [] : c.runs.map((r) => runRow({ c, r: r as CodeChangeRun }))));

/** Each open run's signs of life: a session that wrote a minute ago, but for the two the page is to say something of. */
const pulse = (): ShipPulseRun[] => ALL.filter(({ c }) => !c.landed_at && c.runs.length).map(({ x, c, session }) => ({
  run_id: (c.runs[0] as CodeChangeRun)._id,
  machine: { name: "Studio Mac", online: true, last_seen: Date.now() - 20_000 },
  session: {
    conversation_id: session.conversation_id, last_active_at: Date.now() - (x.life === "stalled" ? 70 * MIN : MIN), running: x.life !== "stalled",
    ...(x.life === "stalled" ? { wake: { kind: "time" as const, due: Date.now() - 48 * MIN } } : {}),
    ...(x.life === "limit" ? { stopped: { kind: "limit", since: Date.now() - 9 * MIN, resets_at: Date.now() + 52 * MIN } } : {}),
  },
  ...(x.turn ? { line: { state: "waits" as const, of: 7, asked_at: Date.now() - 4_000, parked_until: null } } : {}),
}));

const commit = (title: string) => { const { c, session, x } = ALL.find((a) => a.x.title === title)!; return { sha: c.landed_sha!, subject: c.title, at: NOW - x.ago * MIN, main_at: NOW - x.ago * MIN, author: c.owner, tasks: [], session: { ...session, user_id: c.user_id }, branch: null, ci: "passed" }; };
const waits = (t: string) => ALL.filter(({ x }) => x.to?.[t] && x.to[t] !== "live").map(({ x }) => commit(x.title));
const targets = Object.entries(DEPLOY).map(([name, d]) => {
  const queue = waits(name), going = queue.filter((q) => ALL.some(({ x }) => x.title === q.subject && x.to![name] === "going_out"));
  const deploy = (n: number, over: object) => ({ _id: cid(`busydeploy${name}${100 + n}`), short_id: `dp-${3000 + n}`, status: "live", action: "deploy", rollback_of: null, sha: shaOf(`${name}${n}`), previous_sha: null, version: null, url: null, source: "cli", started_by: null, note: null, commits: 1, sessions: [], commit_rows: [], created_at: NOW - (d.ago + n * 47 + 7) * MIN, live_at: NOW - (d.ago + n * 47) * MIN, finished_at: null, ...over });
  const open = going.length ? deploy(99, { short_id: d.id, status: "running", sha: going[0]!.sha, commits: going.length, created_at: NOW - d.ago * MIN, live_at: null }) : null;
  const history = [...(open ? [open] : []), ...Array.from({ length: 8 }, (_, n) => deploy(n, {}))];
  return target({ name, repository: REPO, live: history.find((h) => h.status === "live"), open, history, publisher_user_id: PEOPLE.me._id, policy: "auto", queue: { commits: queue.length, shown: queue.length, head_sha: queue[0]?.sha ?? null, after_sha: shaOf(`${name}0`), groups: queue.length ? [{ key: "none", session: null, commits: queue, ci: "passed" }] : [] } });
});
/** Ship runs that landed this week, for what the time left is compared with. */
const shippers = Array.from({ length: 24 }, (_, n) => ({ run_id: cid(`busyshipped${10 + n}`), user_id: PEOPLE.me._id, task_short_id: null, stand_in: false, spawner_conversation_id: null, merged_sha: shaOf(`shipped${n}`), created_at: NOW - (n * 90 + 200 + (n % 7) * 9) * MIN, merged_at: NOW - n * 90 * MIN - 60 * MIN, landing_at: NOW - n * 90 * MIN - (78 + (n % 5) * 6) * MIN }));

export function busyAnswers(): AcmeAnswers {
  const said = answersFor(undefined);
  return {
    ...said,
    "codeChanges:list": () => rows,
    "codeChanges:standing": () => standing,
    "codeChanges:finished": () => ({ page: [], isDone: true, continueCursor: "" }),
    "codeChanges:get": (a) => ALL.find(({ c }) => c.short_id === a?.ref || c._id === a?.ref)?.c ?? null,
    "deployReach:get": (a) => { const c = ALL.find((x) => x.c.landed_sha && String(a?.ref).endsWith(x.c.landed_sha))?.c; return c?.reach ? { _id: a.ref, ref: a.ref, ...c.reach } : null; },
    "deployTargets:view": () => ({ team_id: TEAM_ID, targets, productions: [{ repository: REPO, workspace: WORKSPACE, pause: null, can_pause: true, can_lift: true }] }),
    "workflow_runs:shippingRuns": () => ({ runs, shippers }),
    "shipStatus:shipPulse": () => ({ at: Date.now(), runs: pulse() }),
    "shipStatus:shipQueue": () => ({ state: "none", at: Date.now() }),
    "pull_requests:getPRsForTimeline": () => [],
  };
}
