// Code changes of the Acme world on the phone (docs/architecture/changes.md CH2, CH12, CH13), one in each state a change
// can stand in, answered by function name as the server answers them, so the list, a change's screen, its pill, the rows
// on the task, run, pull request and deploy screens and a public link all read one set. The states are those of the web
// page's mount test (web components/changes/__tests__/changeObjectPage.mount.test.tsx), under Acme's invented people.
import type { CodeChangeDetail, CodeChangeFinding, CodeChangeNote, CodeChangePull, CodeChangeRow, CodeChangeRun, CodeChangeStanding, CodeChangeWriter, SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import { ACME_ANSWERS, type AcmeAnswers } from "@codecast/web/lib/acmeWorld/convexStub";
import { DAY, HOUR, MIN, PEOPLE, SESSIONS, TASKS, TEAM_ID, WORKSPACE, cid } from "@codecast/web/lib/acmeWorld/world";
import { WORKFLOW_RUNS } from "@codecast/web/lib/acmeWorld/workflows";
import { splitCodeChange } from "@codecast/web/lib/changes/record";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import { router } from "expo-router";

const NOW = Date.now();
const API = "acme/acme-api";
const WEB = "acme/web";
const me: string = PEOPLE.me._id;
const sha = (n: number) => `${(0xabc1230 + n * 7919).toString(16)}`.repeat(6).slice(0, 40);
const BASE = "1b3d5f7a9c2e4b6d8f0a1c3e5b7d9f2a4c6e8b0d";
/** The link that is on: a made-up token, shaped as a real one. */
export const SHARE_TOKEN = "00000000-0000-4000-8000-00000000c0de";

const session = (k: keyof typeof SESSIONS) => ({ conversation_id: SESSIONS[k]._id, short_id: SESSIONS[k].short_id, title: SESSIONS[k].title });
const writer = (k: keyof typeof SESSIONS, over: Partial<CodeChangeWriter> = {}): CodeChangeWriter => ({ ...session(k), state: "idle", paths: ["src/webhooks.ts"], path_count: 1, created_at: NOW - 2 * HOUR, ...over });
/**
 * The tasks these changes are for. A task's screen asks for its changes by a real task's id (web useTaskCodeChanges), a
 * shape the world's own tasks (`hero-t1`, ct-4182) do not have, so a change linked to one of those would name a task whose
 * screen lists no changes. Only these are linked.
 */
type SampleTask = Record<string, any> & { _id: string };
const ownTask = (name: string, short_id: string, title: string): SampleTask => ({ ...TASKS(NOW)[0]!, _id: cid(name), short_id, title, status: "in_progress" });
const OWN_TASK = ownTask("taskdelivery", "ct-4290", "Deliveries that fail say so and recover");
const TRUST_TASK = ownTask("tasktrust", "ct-4291", "Webhooks a customer can trust");
const ALL_TASKS = [OWN_TASK, TRUST_TASK];
const task = (id: string) => { const t = ALL_TASKS.find((x) => x._id === id)!; return { task_id: id, task: { _id: id, short_id: t.short_id, title: t.title, status: t.status } }; };

// ── runs ─────────────────────────────────────────────────────────────────────

const runId = (n: number, k = 1) => cid(`run${n}x${k}`);
type Node = CodeChangeRun["node_statuses"][number];
const node = (node_id: string, status: string, from: number, to: number | null, over: Partial<Node> = {}): Node => ({ node_id, status, started_at: NOW - from * MIN, ...(to === null ? {} : { completed_at: NOW - to * MIN }), ...over });
const run = (n: number, nodes: Node[], over: Partial<CodeChangeRun> = {}, k = 1): CodeChangeRun => ({
  _id: runId(n, k), workflow_name: "change", status: "running", user_id: me, created_at: NOW - 40 * MIN, updated_at: NOW - MIN,
  current_node_id: nodes.at(-1)!.node_id, node_statuses: nodes, ...over,
});
const passed = [node("ci", "completed", 38, 30, { label: "Local CI", outcome: "success", result_preview: "412 tests pass, 0 type errors" }), node("review", "completed", 30, 18, { label: "Review", outcome: "success", result_preview: "Approved. The backoff cap matches the queue's own limit." })];
const at = (n: number, id: string, label: string, over: Partial<CodeChangeRun> = {}, status = "running") => run(n, [...passed, node(id, status, 12, status === "running" ? null : 8, { label })], over);
const stopped = (n: number, reason: string, over: Partial<CodeChangeRun> = {}) => run(n, [node("ci", "failed", 38, 30, { label: "Local CI", outcome: "failure", session_id: SESSIONS.api._id, result_preview: reason.replace(/^Stopped: /, "") })], { status: "failed", fail_reason: reason, ...over });

// ── pull requests ────────────────────────────────────────────────────────────

const green = ["typecheck", "lint", "unit", "integration", "build"].map((name) => ({ name, status: "completed", conclusion: "success", url: `https://github.com/${API}/actions` }));
const pull = (n: number, number: number, title: string, over: Partial<CodeChangePull> = {}): CodeChangePull => ({
  _id: cid(`chpull${number}`), repository: API, number, title, state: "open", head_ref: `feat/change-${n}`, base_ref: "main", head_sha: sha(n), author_github_username: "sarah",
  created_at: NOW - 6 * HOUR, updated_at: NOW - 20 * MIN, additions: 41, deletions: 6, changed_files: 3, checks: green, checks_state: "success", ...over,
});
const withPull = (n: number, number: number, title: string, over: Partial<CodeChangePull> = {}) => ({ pr_number: number, pr: pull(n, number, title, over), branch: `feat/change-${n}`, head_sha: sha(n) });

const PATCH = `@@ -8,7 +8,12 @@ import { queue } from "./queue";
 export async function deliver(event: WebhookEvent) {
-  const res = await fetch(event.endpoint, signed(event));
-  return res.status;
+  const res = await fetch(event.endpoint, { ...signed(event), signal: AbortSignal.timeout(10_000) });
+  if (res.status === 410) return queue.close(event, "The endpoint is gone");
+  if (res.status >= 500) return queue.later(event, backoff(event.attempt));
+  return queue.done(event);
 }
`;
const FILES = [
  { filename: "src/webhooks.ts", status: "modified", additions: 4, deletions: 2, changes: 6, patch: PATCH },
  { filename: "src/billing/providers/stripe/events/subscriptionRenewalReminder.test.ts", status: "added", additions: 31, deletions: 0, changes: 31, patch: "@@ -0,0 +1,3 @@\n+test(\"a 410 closes the endpoint\", async () => {\n+  expect(await deliver(gone)).toEqual({ closed: true });\n+});" },
  { filename: "public/fixtures/event.bin", status: "modified", additions: 0, deletions: 0, changes: 0 },
];

// ── landings ─────────────────────────────────────────────────────────────────

type State = "waiting" | "going_out" | "live" | "failed" | "rolled_back";
const deployRow = (n: number, target: string, status: string, at = NOW - 6 * MIN, s = sha(n)) => ({ short_id: `dp-${9000 + n * 10 + (target === "web" ? 0 : 1)}`, status, sha: s, at, url: null, ...(status === "failed" ? { note: "The health check answered 503 for two minutes" } : {}) });
const STATUS: Record<State, string | null> = { waiting: null, going_out: "running", live: "live", failed: "failed", rolled_back: "rolled_back" };
const targetOf = (n: number, target: string, state: State, over: Record<string, unknown> = {}) => ({ target, state, deploy: STATUS[state] ? deployRow(n, target, STATUS[state]!) : null, now: state === "live" ? deployRow(n, target, "live") : null, ...over });
const landed = (n: number, state: State | null, ago = 25 * MIN, more: ReturnType<typeof targetOf>[] = []): Partial<CodeChangeDetail> => ({
  landed_at: NOW - ago, landed_sha: sha(n), landed_base_sha: BASE, landed_shas: [sha(n)], head_sha: sha(n), reach_read: "read",
  commits: [{ sha: sha(n), subject: SEEDS_TITLE.get(n) ?? null, at: NOW - ago }],
  ...(state ? { reach: { state, sha: sha(n), targets: [targetOf(n, "web", state), ...more] } as any } : {}),
});
const SEEDS_TITLE = new Map<number, string>();

const finding = (n: number, k: number, over: Partial<CodeChangeFinding>): CodeChangeFinding => ({ _id: cid(`find${n}x${k}`), content: "", resolved: false, created_at: NOW - (30 - k) * MIN, ...over });
const note = (n: number, k: number, over: Partial<CodeChangeNote>): CodeChangeNote => ({ _id: cid(`note${n}x${k}`), kind: "note", text: "", created_at: NOW - (20 - k) * MIN, author: null, session: null, ...over });

const CARD = { _id: cid("chcard"), short_id: "sd-9101", question: "Ship webhook deliveries that stop after ten seconds?", status: "pending", category: "product", options: [{ label: "Ship" }, { label: "No" }], asked_user_ids: [me], created_at: NOW - 9 * MIN };
const CARD_SARAH = { ...CARD, _id: cid("chcardsarah"), short_id: "sd-9102", question: "Charge late invoices a fee from January?", asked_user_ids: [PEOPLE.sarah._id] };
const gate = (card: { _id: string }) => ({ status: "paused", gate_node_id: "gate", gate_decision_id: card._id, gate_decision_status: "pending" });

// ── the changes ──────────────────────────────────────────────────────────────

type Seed = { n: number; title: string; over?: () => Partial<CodeChangeDetail> };
const SEEDS: Seed[] = [
  { n: 101, title: "Stop waiting on webhook endpoints after ten seconds", over: () => ({ ...task(OWN_TASK._id), branch: "feat/delivery-timeout", summary: "A delivery used to hold its worker for as long as the endpoint kept it waiting. It now gives up after **ten seconds** and goes to the retry queue.\n\n- A 410 closes the endpoint\n- A 5xx retries with backoff", summary_source: "writer", title_source: "person", runs: [at(101, "gate", "Approve", gate(CARD), "running")], decision: CARD, writer: session("lead"), writers: [writer("lead", { state: "working", paths: ["src/webhooks.ts"], path_count: 1 })] }) },
  { n: 102, title: "Charge a late fee on overdue invoices", over: () => ({ user_id: PEOPLE.sarah._id, owner: PEOPLE.sarah.name, runs: [at(102, "gate", "Approve", { ...gate(CARD_SARAH), user_id: PEOPLE.sarah._id })], decision: CARD_SARAH, writer: session("stripe"), writers: [writer("stripe")] }) },
  { n: 103, title: "Show why each delivery failed", over: () => ({ repository: WEB, branch: "feat/failure-reasons", writer: session("ui"), writers: [writer("ui", { state: "working" })] }) },
  { n: 104, title: "Name the retry queue's metrics", over: () => ({ started_at: undefined, repository: undefined }) },
  { n: 105, title: "Cap the rate limiter's memory", over: () => ({ branch: "fix/limiter-memory", runs: [run(105, [node("ci", "running", 5, null, { label: "Local CI" })])], writer: session("rate"), writers: [writer("rate", { state: "working" })] }) },
  { n: 106, title: "Sign every webhook payload with the endpoint's own secret, and say in the dashboard which deliveries were sent unsigned before the change", over: () => ({ ...task(TRUST_TASK._id), branch: "feat/sign-every-webhook-payload-with-the-endpoints-own-secret", runs: [run(106, [passed[0]!, node("review", "running", 6, null, { label: "Review" })])] }) },
  { n: 107, title: "Read invoices from the replica", over: () => ({ ...task(OWN_TASK._id), branch: "perf/invoice-replica", runs: [at(107, "land", "Land")] }) },
  {
    n: 108, title: "Retry a delivery from the dashboard",
    over: () => ({
      ...withPull(108, 108, "Retry a delivery from the dashboard", { checks: [{ name: "unit", status: "completed", conclusion: "failure" }, { name: "e2e: dashboard", status: "in_progress", conclusion: null }, ...green], checks_state: "failure" }),
      ...task(TRUST_TASK._id), writer: session("ui"), writers: [writer("ui", { state: "working" }), { private: true }],
      runs: [run(108, [passed[0]!, node("review", "failed", 30, 18, { label: "Review", outcome: "failure", session_id: SESSIONS.api._id, visits: 2, result_preview: "Two findings: the count is off by one, and a retry can be pressed twice before the first answers." }), node("fix", "running", 12, null, { label: "Fix" })], { waiting_on_session: { node_id: "review", conversation_id: SESSIONS.ui._id, since: NOW - 12 * MIN } }), stopped(108, "Stopped: CI failed on this change", { _id: runId(108, 2), created_at: NOW - 3 * HOUR }), { private: true, live: false }],
      findings: [
        finding(108, 1, { content: "The attempt count is off by one: `history()` starts at 0 and the dashboard prints it as is, so a third attempt reads **2**.", file_path: "src/webhooks.ts", line_number: 48, severity: "high" }),
        finding(108, 2, { content: "Retry can be pressed twice before the first press answers.", file_path: "src/billing/providers/stripe/events/subscriptionRenewalReminder.ts", line_number: 112, severity: "medium" }),
        finding(108, 3, { content: "Name the column for what it holds.", resolved: true, disposition: "fixed", severity: "low" }),
      ],
      notes: [note(108, 1, { kind: "review", text: "The queue half reads well. The dashboard half needs the two findings closed before it goes out.", session: session("lead") }), note(108, 2, { kind: "blocker", text: "Waiting on the staging key for the dashboard's end-to-end test.", session: { private: true }, created_at: NOW - 5 * HOUR }), note(108, 3, { kind: "progress", text: "Maya is testing this on staging.", author: PEOPLE.maya.name })],
    }),
  },
  { n: 109, title: "Group failed deliveries by endpoint", over: () => withPull(109, 109, "Group failed deliveries by endpoint", { review_decision: "CHANGES_REQUESTED", author_github_username: "alexrivera" }) },
  { n: 110, title: "Drop the old webhook receiver", over: () => ({ branch: "chore/old-receiver", runs: [stopped(110, "Stopped: CI failed on this change", { user_id: PEOPLE.sarah._id })], writer: session("api") }) },
  { n: 111, title: "Page on-call when retries run out", over: () => ({ branch: "feat/page-on-call", runs: [stopped(111, "Stopped: the station was cut off", { stop_station: "ci" })], writer: session("lead") }) },
  { n: 112, title: "Document the retry policy", over: () => ({ branch: "docs/retry-policy", runs: [stopped(112, "Cancelled by user")], writer: session("lead") }) },
  { n: 113, title: "Move the ledger to batches", over: () => ({ branch: "perf/ledger-batches", runs: [run(113, [...passed, node("land", "failed", 12, 8, { label: "Land" })], { status: "failed", fail_reason: "Stopped: It is not known whether this run landed the change" })] }) },
  { n: 114, title: "Backfill the events Stripe sent while we were down", over: () => ({ ...task(TRUST_TASK._id), ...withPull(114, 114, "Backfill the events Stripe sent while we were down", { review_decision: "APPROVED" }) }) },
  { n: 115, title: "Let a payout skip a holiday", over: () => ({ ...withPull(115, 115, "Let a payout skip a holiday", { review_decision: "REVIEW_REQUIRED" }) }) },
  { n: 116, title: "Send invoices as PDF", over: () => ({ ...landed(116, null, 9 * MIN), landed_base_sha: undefined, reach: { state: "going_out", sha: sha(116), targets: [targetOf(116, "mobile", "going_out")] } as any }) },
  { n: 117, title: "Alert when the retry queue backs up", over: () => ({ ...landed(117, "failed", 40 * MIN, [targetOf(117, "worker", "live")]) }) },
  { n: 118, title: "Rename the billing tables in the docs", over: () => ({ ...landed(118, null, 3 * HOUR), repository: "acme/handbook", deploys: false, landed_base_sha: undefined, landed_shas: [sha(118), sha(218)], commits: [{ sha: sha(118), subject: "Rename the billing tables in the docs", at: NOW - 3 * HOUR }, { sha: sha(218), subject: "Fix the links the rename broke", at: NOW - 3 * HOUR }] }) },
  { n: 119, title: "Turn a refund into one press", over: () => ({ ...landed(119, "live", 5 * HOUR, [targetOf(119, "worker", "live"), targetOf(119, "docs site and changelog", "live")]), landed_base_sha: undefined, summary: "Refunds took four screens. They take one press and a confirm.", summary_source: "person", runs: [at(119, "land", "Land", { status: "completed", gate_decision_id: cid("chcardold"), gate_decision_status: "answered" }, "completed")], share_token: SHARE_TOKEN, shared_words: { title: "Turn a refund into one press", summary: "Refunds took four screens. They take one press." }, title_source: "person" }) },
  { n: 120, title: "Round tax per line", over: () => ({ ...task(OWN_TASK._id), ...landed(120, "live", 26 * HOUR), reach: { state: "live", sha: sha(120), targets: [targetOf(120, "web", "live", { deploy: deployRow(120, "web", "live", NOW - 25 * HOUR), now: deployRow(131, "web", "live", NOW - 170 * MIN) })] } as any, reverted_at: NOW - 3 * HOUR, reverted_sha: sha(131), later: [{ kind: "reverted", sha: sha(131), at: NOW - 3 * HOUR, change: { short_id: "chg-119", title: "Turn a refund into one press" } }] }) },
  { n: 121, title: "A second search box for deliveries", over: () => ({ closed_at: NOW - 7 * HOUR, closed_note: "One box finds both.", branch: "feat/second-search" }) },
  { n: 122, title: "Poll endpoints for health", over: () => ({ ...withPull(122, 122, "Poll endpoints for health"), closed_at: NOW - 30 * HOUR }) },
  { n: 123, title: "Compress the audit export", over: () => ({ ...landed(123, null, 2 * HOUR), reach_read: "unreadable" }) },
  { n: 124, title: "Split the checkout page", over: () => ({ repository: WEB, branch: "feat/split-checkout", runs: [{ private: true, live: true }] }) },
  { n: 125, title: "Rotate the signing keys", over: () => ({ pr_number: 125, pr: { private: true }, branch: "chore/rotate-keys", task_id: cid("secrettask"), task: { private: true }, writers: [{ private: true }], writer: { private: true } }) },
  { n: 126, title: "Webhook retries and Friday's fixes", over: () => ({ source: "checkout", checkout_key: "device1:/Users/alex/src/acme-api", ...withPull(126, 126, "Webhook retries and Friday's fixes", { review_decision: "APPROVED", checks_state: "pending", checks: [...green, { name: "e2e", status: "in_progress", conclusion: null }] }), writers: [writer("lead", { commit_subject: "Give up on an endpoint after ten seconds", paths: ["src/webhooks.ts"], path_count: 1, state: "working" }), writer("stripe", { commit_subject: "Cover the renewal reminder", paths: [FILES[1]!.filename], path_count: 1 }), { private: true }] }) },
  { n: 127, title: "Rate limit sign-ups", over: () => ({ ...landed(127, "rolled_back"), reach: { state: "rolled_back", sha: sha(127), targets: [targetOf(127, "web", "rolled_back", { now: deployRow(119, "web", "live", NOW - 2 * MIN) })] } as any, writer: session("rate") }) },
  { n: 128, title: "Warm the invoice cache", over: () => ({ ...landed(128, "waiting"), runs: [run(128, [...passed, node("land", "completed", 12, 10, { label: "Land" }), node("deploy__wait", "running", 10, null, { label: "Wait for the deploy", result_preview: "waiting for a press" })])] }) },
  { n: 129, title: "Raise the export limit", over: () => ({ branch: "feat/export-limit", runs: [at(129, "land__wait_main", "Wait for main")] }) },
  { n: 130, title: "Ask before a bulk refund", over: () => ({ branch: "feat/bulk-refund", runs: [run(130, [passed[0]!, node("review", "failed", 30, 18, { label: "Review", outcome: "failure", session_id: SESSIONS.api._id }), node("fix", "running", 12, null, { label: "Fix" })], { waiting_on_session: { node_id: "review", conversation_id: SESSIONS.api._id, since: NOW - 12 * MIN, blocked: true } })], writer: session("api") }) },
];
for (const s of SEEDS) SEEDS_TITLE.set(s.n, s.title);

const detailOf = ({ n, title, over }: Seed): CodeChangeDetail => {
  const more = over?.() ?? {};
  return {
    _id: cid(`chg${n}`), short_id: `chg-${n}`, user_id: me, workspace: WORKSPACE, team_id: TEAM_ID, title, title_source: "files", source: "branch", repository: API,
    started_at: NOW - 3 * HOUR, created_at: NOW - 3 * HOUR + n, updated_at: more.closed_at ?? more.landed_at ?? NOW - (n - 100) * MIN,
    task: null, owner: PEOPLE.me.name, writer: null, asked_by: null, writers: [], pr: null, runs: [], notes: [], findings: [], decision: null, reach: null, reach_read: "none", deploys: true, commits: [], later: [], ...more,
  };
};
export const CHANGES: CodeChangeDetail[] = SEEDS.map(detailOf);

/** Older landings, for a Shipped group longer than one slice and pages behind it. */
const older = (from: number, count: number, days: number): CodeChangeRow[] => Array.from({ length: count }, (_, i) => ({
  _id: cid(`chgold${from + i}x`), short_id: `chg-${from + i}`, user_id: PEOPLE.maya._id, workspace: WORKSPACE, team_id: TEAM_ID, title: `${["Tidy the refund ledger", "Faster invoice search", "Clearer payout emails"][i % 3]}, part ${i + 1}`,
  title_source: "files" as const, source: "branch" as const, repository: i % 4 ? API : WEB, landed_at: NOW - (days + i) * DAY, landed_sha: sha(from + i), landed_shas: [sha(from + i)], started_at: NOW - (days + i + 1) * DAY, created_at: NOW - (days + i + 1) * DAY, updated_at: NOW - (days + i) * DAY,
}));
const rowOf = (c: CodeChangeDetail) => splitCodeChange(c, undefined, NOW).row as CodeChangeRow;
const LISTED = [...CHANGES.map(rowOf), ...older(1, 80, 9)];

/** Where each stands, as the list reads them all at once (convex codeChanges.standing). */
const standingOf = (c: CodeChangeDetail): CodeChangeStanding =>
  (c.landed_at ? { change_id: c._id, reach: c.reach, reach_read: c.reach_read, deploys: c.deploys } : { change_id: c._id, run: c.runs[0] ?? null });
const find = (ref: unknown) => { const r = String(ref ?? "").toLowerCase(); return CHANGES.find((c) => c.short_id === r || c._id === r); };
const PULLS = CHANGES.flatMap((c) => (c.pr && !("private" in c.pr) ? [{ ...c.pr, _creationTime: c.created_at, team_id: TEAM_ID, body: "Why, and how it was checked.", files: FILES, commits: [], linked_session_ids: [], task_ids: [], files_synced_at: NOW }] : []));
const RUNS = CHANGES.flatMap((c) => c.runs.flatMap((r) => ("private" in r ? [] : [{
  ...r, workflow_slug: "change", workflow_label: "Change", workspace: WORKSPACE, team_id: TEAM_ID, repository: API, project_path: "/Users/alex/src/acme-api", change_id: c._id, change_short_id: c.short_id, change_title: c.title,
  task_id: c.task_id, task_short_id: c.task && !("private" in c.task) ? c.task.short_id : undefined, task_title: c.task && !("private" in c.task) ? c.task.title : undefined, run_kind: "workflow",
}])));
/** A run of the same task that no change holds. */
const LOOSE_RUN = { ...RUNS[0]!, _id: runId(900), status: "completed", workflow_name: "review", workflow_slug: "review", workflow_label: "Review", change_id: undefined, change_short_id: undefined, change_title: undefined, task_id: OWN_TASK._id, task_short_id: OWN_TASK.short_id, task_title: OWN_TASK.title, gate_decision_id: undefined, gate_decision_status: undefined, created_at: NOW - 5 * HOUR, updated_at: NOW - 5 * HOUR };
const DEPLOYS = CHANGES.flatMap((c) => (c.reach?.targets ?? []).flatMap((x: any) => (x.deploy ? [{
  ...x.deploy, _id: cid(`dep${x.deploy.short_id}`), target: x.target, repository: API, workspace: WORKSPACE, team_id: TEAM_ID, created_at: x.deploy.at - 4 * MIN, finished_at: x.deploy.status === "running" ? undefined : x.deploy.at, commit_rows: [{ sha: c.landed_sha, subject: c.title, at: c.landed_at }],
}] : [])));
const target = (name: string) => ({
  _id: cid(`target${name}`), name, repository: API, workspace: WORKSPACE, policy: "manual", runs: "here", can_deploy: true, history: DEPLOYS.filter((d) => d.target === name), live: DEPLOYS.find((d) => d.target === name && d.status === "live") ?? null, open: null,
  queue: { head_sha: sha(128), head_ci: name === "worker" ? "failed" : "passed", known: true, groups: [], commits: 1, shown: 1, untouched: 0 },
});

const STAGE_NAMES = ["Work", "Check", "Land", "Deploy", "Live"];
const shared: SharedCodeChange = {
  short_id: "chg-119", title: "Turn a refund into one press", summary: "Refunds took four screens. They take one press.", created_at: NOW - 9 * HOUR, started_at: NOW - 9 * HOUR, landed_at: NOW - 5 * HOUR, closed_at: null, reverted_at: null, live_at: NOW - 5 * HOUR + 8 * MIN,
  stages: STAGE_NAMES.map((label) => ({ id: label.toLowerCase(), label, state: "done" })), now: { stage: "live", state: "done", word: "live", tone: "green", since: null },
};
const sharedStopped: SharedCodeChange = {
  ...shared, short_id: "chg-901", title: "A code change", summary: null, landed_at: null, live_at: undefined, stopped_at: NOW - HOUR,
  stages: STAGE_NAMES.map((label, i) => ({ id: label.toLowerCase(), label, state: ["done", "failed", "ahead", "ahead", "ahead"][i]! })), now: { stage: "check", state: "failed", word: "stopped", tone: "red", since: null },
};

/** A read that never comes back with an answer: a thrown one is what useQueryNoThrow reports as an error. */
const down = () => { throw new Error("[storeShots] this read fails on purpose"); };
/** What a scene has taken over, by function name (`__changeShots.serve`). */
const scene: { over: AcmeAnswers } = { over: {} };
const held = (name: string, answer: (a: any) => unknown) => (a: any) => (scene.over[name] ?? answer)(a);
const world = (name: string) => ACME_ANSWERS[name];

const CARDS = [CARD, CARD_SARAH, { ...CARD, _id: cid("chcardold"), short_id: "sd-9090", question: "Ship refunds in one press?", status: "answered", answer: "Ship" }].map((c) => ({
  ...c, conversation_id: SESSIONS.lead._id, session_id: `${SESSIONS.lead._id}-sess`, blocking: true, user_id: me, team_id: TEAM_ID, workspace: WORKSPACE,
  context_md: "**What happened:** a stuck endpoint held twelve workers for four minutes on Tuesday.\n**Recommended:** ship.",
  options: [{ label: "Ship", description: "A delivery gives up after ten seconds and retries." }, { label: "No", description: "Deliveries keep waiting as they do now." }],
}));

/** The author's walk through chg-114, on its task. */
const GUIDE = {
  _id: TRUST_TASK._id, task: { id: TRUST_TASK._id },
  change_guide: {
    summary: "Read the delivery loop first; the test only pins what it says.",
    steps: [
      { title: "Give up after ten seconds", why: "A stuck endpoint held its worker for as long as it liked. The signal ends the wait, and the queue takes the delivery back.", file: "src/webhooks.ts", start: 8, end: 14 },
      { title: "Pin the 410", why: "An endpoint that says it is gone is closed, never retried.", file: "src/billing/providers/stripe/events/subscriptionRenewalReminder.test.ts", start: 1, end: 3, hunk: "@@ -0,0 +1,3 @@\n+test(\"a 410 closes the endpoint\", async () => {\n+  expect(await deliver(gone)).toEqual({ closed: true });\n+});" },
    ],
  },
};

/** A thread that names changes as a person or an agent writes them: in a sentence, titled, alone on a line, and one nobody can read. */
const NAMING = [
  { _id: "hero-chg-m1", role: "user", content: `Where do chg-101 and chg-119 stand, and ${OWN_TASK.short_id}?`, timestamp: NOW - 9 * MIN },
  { _id: "hero-chg-m2", role: "assistant", content: `chg-101 waits on your answer, and chg-119 is live. @[Alert when the retry queue backs up chg-117] failed to deploy, chg-108 is being fixed, and chg-120 was reverted.\n\nThe one to look at first:\n\nchg-114\n\nBoth came out of ${OWN_TASK.short_id}, which ${SESSIONS.lead.short_id} holds, and @alex asked for sd-9090. \`feat/refund-press\` is the branch.\n\nI cannot open chg-901.`, timestamp: NOW - 8 * MIN },
];

const commitOf = (want?: string) => { const c = CHANGES.find((x) => x.landed_shas?.includes(want!)); return c ? { _id: cid(`commit${want!.slice(0, 7)}`), sha: want!, repository: c.repository, message: c.title, timestamp: c.landed_at, author_name: PEOPLE.me.name, files_changed: 3, insertions: 35, deletions: 2, files: FILES } : null; };

const ANSWERS: AcmeAnswers = {
  "codeChanges:list": () => LISTED,
  "codeChanges:standing": () => CHANGES.filter((c) => !c.closed_at).map(standingOf),
  "codeChanges:finished": (a) => (a.how === "shipped" && !a.paginationOpts?.cursor ? { page: older(200, 12, 95), isDone: true, continueCursor: "end" } : { page: [], isDone: true, continueCursor: "end" }),
  // Each refusal, wait and failure the screens word has an id of its own.
  "codeChanges:get": (a) => (/^chg-90[12]$/.test(a.ref) ? null : a.ref === "chg-903" ? undefined : a.ref === "chg-904" ? down() : find(a.ref) ?? (LISTED.some((c) => c.short_id === a.ref || c._id === a.ref) ? down() : null)),
  "codeChanges:getShared": (a) => (a.share_token === SHARE_TOKEN ? { ...shared, short_id: "chg-902" } : a.share_token === "stopped" ? sharedStopped : a.share_token === "unreadable" ? down() : null),
  "codeChanges:forTask": (a) => CHANGES.filter((c) => c.task_id && (c.task_id === a.task || ALL_TASKS.some((t) => t._id === c.task_id && t.short_id === a.task))).map(rowOf),
  "codeChanges:forConversation": (a) => CHANGES.filter((c) => c.writer && "conversation_id" in c.writer && c.writer.conversation_id === a.conversation_id).map(rowOf),
  "codeChanges:landedAs": (a) => CHANGES.filter((c) => c.landed_sha && (a.shas ?? []).includes(c.landed_sha)).map(rowOf),
  "deployReach:get": (a) => { const c = CHANGES.find((x) => x.landed_sha && String(a.ref).includes(x.landed_sha)); return c?.reach ? { ...c.reach, _id: a.ref, ref: a.ref } : null; },
  "deployTargets:view": () => ({ team_id: TEAM_ID, targets: [target("web"), target("worker"), target("mobile")], productions: [] }),
  "deployRefs:recentStamp": () => "deploys",
  "deployRefs:recentForTeam": () => DEPLOYS,
  "deployRefs:whereIs": (a) => { const d = DEPLOYS.find((x) => x.short_id === a.ref); return d ? { team_id: TEAM_ID, target: d.target, repository: API } : null; },
  "deploys:get": (a) => DEPLOYS.find((d) => d.short_id === a.id || d._id === a.id || d.short_id === a.ref) ?? null,
  "checkouts:forTeam": () => [],
  "workflow_runs:shippingRuns": () => ({ runs: [], shippers: [] }),
  "workflow_runs:get": (a) => RUNS.find((r) => r._id === a?.id) ?? WORKFLOW_RUNS(NOW).find((r) => r._id === a?.id) ?? null,
  "workflow_runs:listRuns": (a) => (ALL_TASKS.some((t) => t._id === a?.task_id) ? [...RUNS, LOOSE_RUN].filter((r) => r.task_id === a.task_id) : world("workflow_runs:listRuns")?.(a) ?? []),
  "pull_requests:getPRsForTimeline": () => PULLS,
  "pull_requests:webGet": (a) => PULLS.find((p) => p._id === a?.id || p._id === a?.pr_id || p._id === a?.pull_request_id) ?? world("pull_requests:webGet")?.(a) ?? null,
  "pull_requests:getPRByNumber": (a) => PULLS.find((p) => p.number === Number(a?.number)) ?? world("pull_requests:getPRByNumber")?.(a) ?? null,
  // A diff between two commits needs a signed-in reader, which this world has none of: a landing with a base says so, and
  // chg-116, chg-118 and chg-119 are read commit by commit.
  "repos:getCompare": (a) => (a.head === sha(117) || a.head === sha(123) ? null : { ahead_by: 1, behind_by: 0, total_commits: 1, status: "ahead", commits: [], files: FILES }),
  "commits:getCommitBySha": (a) => commitOf(a?.sha) ?? world("commits:getCommitBySha")?.(a) ?? null,
  "commits:webGet": (a) => commitOf(a?.sha) ?? world("commits:webGet")?.(a) ?? null,
  "sessionDecisions:getWithDoc": (a) => { const d = CARDS.find((c) => c._id === a?.decision_id || c.short_id === a?.decision_id); return d ? { _id: d._id, decision: d, doc: null, task: null, stack: null, ladder: [], grant_offer: null, grant: null, superseded: null, asked_users: Object.values(PEOPLE).filter((p) => d.asked_user_ids.includes(p._id)).map(({ _id, name }) => ({ _id, name })), holder_role: null } : world("sessionDecisions:getWithDoc")?.(a) ?? null; },
  "prCli:mergeAccess": () => ({ held: false, can_bypass: false, merge_state: "CLEAN", as: "viewer" }),
};

export const CHANGE_ANSWERS: AcmeAnswers = Object.fromEntries(Object.entries(ANSWERS).map(([name, answer]) => [name, held(name, answer)]));

export function seedChanges(s: any) {
  s.syncTable("sessionDecisions", CARDS.filter((c) => c.asked_user_ids.includes(me)), { isDelta: true });
  s.syncTable("tasks", ALL_TASKS, { isDelta: true });
  s.syncTable("taskEvidence", [GUIDE], { isDelta: true });
  s.applyTailMessages(SESSIONS.stripe._id, 0, NAMING, null);
}

// Scenes from a console (scripts/hermes-eval.mjs): a server that answers a read another way, for the screens opened after.
(globalThis as any).__changeShots = {
  /** Opens a screen by its address, and sets the look a shot is taken in (`{ theme: "light", mobile_text_size: "large" }`). */
  go: (href: string) => router.push(href as never),
  back: () => router.canGoBack() && router.back(),
  state: () => useInboxStore.getState(),
  /** Empties what this window holds of a collection, as a first visit finds it. */
  forget: (collection: string) => useInboxStore.setState({ [collection]: {} } as never),
  look: (ui: Record<string, unknown>) => useInboxStore.getState().updateClientUI(ui as never),
  serve: (name: string, how: "down" | "wait" | "none" | "empty" | "back") => {
    const as: Record<string, ((a: any) => unknown) | undefined> = { down, wait: () => undefined, none: () => null, empty: () => (name === "codeChanges:finished" ? { page: [], isDone: true, continueCursor: "" } : []) };
    if (how === "back") delete scene.over[name];
    else scene.over[name] = as[how]!;
  },
};
