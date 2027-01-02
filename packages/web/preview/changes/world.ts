// What the gallery's offline server answers: every sample change as `codeChanges.get` sends it, and the reads around it
// (the list, its runs, its pull requests, its deploys, its code, the task and the public page), over the Acme world's own
// answers. The states come from the tables the tests hold; this file gives each its own ids, people, code and times.
import type { CodeChangeDetail, CodeChangeRow, CodeChangeRun, CodeChangeStanding, SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import { changeLifecycle, publicNote, publicWord, storedChangeFacts } from "@codecast/shared/changeLifecycle";
import { splitCodeChange } from "../../lib/changes/record";
import { FANOUT_FLOW } from "../../lib/ship/journeyFixtures";
import { galleryChangeAnswers, GALLERY_CHANGE_KEYS } from "../../lib/renderGalleryChanges";
import type { AcmeAnswers } from "../../lib/acmeWorld/convexStub";
import { docsAnswers } from "../../lib/docsShots/answers";
import { PEOPLE, SESSIONS, TEAM_ID, WORKSPACE, cid } from "../../lib/acmeWorld/world";
import { asked, BASE, card, DEC, SES, SHA, STATES, target } from "../../test-helpers/changeStates";
import { CHANGE_NOW, changeAnswer } from "../../test-helpers/codeChanges";
import { VIEWER_ID, TEAM_ID as TEST_TEAM } from "../../test-helpers/ids";
import { SAMPLES, shortOf, type Sample, type View } from "./catalogue";
import { filesFor } from "./files";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.now();
const me = PEOPLE.me._id;
/** The tasks these changes answer: rows of the gallery's own, dressed as the world's, whose ids the task page reads by. */
const TASK_IDS: Record<string, { _id: string; title: string; status: string; like: string }> = {
  "ct-4201": { _id: cid("taskwebhooks"), title: "No webhook is lost when an endpoint is down", status: "in_progress", like: "ct-4182" },
  "ct-4202": { _id: cid("tasklimits"), title: "One customer cannot slow the API for the rest", status: "in_progress", like: "ct-4179" },
};
/** The deploy target a repository's change goes out to, where its state says only "web". */
const TARGET_OF: Record<string, string> = { "acme/billing": "api", "acme/web": "web", "acme/gateway": "gateway", "acme/keys": "gateway" };

/** A commit id that is the sample's own, steady from one load to the next. */
export const shaOf = (seed: string) => { let h = 2166136261; let out = ""; for (let i = 0; out.length < 40; i++) { for (const c of `${seed}${i}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; out += h.toString(16).padStart(8, "0"); } return out.slice(0, 40); };
export const runId = (key: string) => cid(`run${key.replace(/_/g, "")}`);
const changeId = (key: string) => cid(`change${key.replace(/_/g, "")}`);
const cardId = (key: string) => cid(`card${key.replace(/_/g, "")}`);
/** The session that wrote a sample, named by its work. */
const sessionOf = (x: Sample) => ({ _id: cid(`ses${x.key.replace(/_/g, "")}`), short_id: `jx7${shaOf(x.key).slice(0, 4)}`, title: x.title });
const sampleOf = (key: string) => SAMPLES.find((x) => x.key === key)!;
/** The stations the tables name, by what the change flow's graph (lib/ship/journeyFixtures) calls them. */
const STATION: Record<string, string> = { land: "merge", land__ship: "merge", land__wait_main: "wait_main", deploy: "deploy__wait", gate: "decide__decide", fix: "brief" };
const GRAPH = { ...FANOUT_FLOW, _id: cid("changeflow"), slug: "change", name: "change", user_id: me, workspace: WORKSPACE, created_at: NOW - 60 * DAY, updated_at: NOW - 9 * DAY };
/** The way to live: a run at one of these has been through every one before it. */
const WAY = ["pr", "checks", "ci", "review", "joined", "verdicts", "merge", "landed", "deploy__wait", "deploy__live"];

/** Rewrites every value of a fixture: its ids, code and people for the sample's, its times for ones near now. */
function rewrite<T>(value: T, swap: (v: string | number) => string | number): T {
  if (typeof value === "string" || typeof value === "number") return swap(value) as T;
  if (Array.isArray(value)) return value.map((v) => rewrite(v, swap)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, swap)])) as T;
}

/** Why the sample deploy that failed did. */
const UNHEALTHY = "The new version never answered its health check, so the last one stayed up";

function build(sample: Sample, i: number): CodeChangeDetail {
  const { key, title, repo } = sample;
  const who = PEOPLE[sample.who ?? "me"];
  const id = changeId(key);
  const ses = sessionOf(sample);
  const [sha, base] = [shaOf(`${key}head`), shaOf(`${key}base`)];
  const number = 480 + i;
  const seen = { conversation: ses._id, decision: { id: cardId(key), short: `sd-${310 + i}` }, ask: { id: cardId(key), short: `sd-${310 + i}` } };
  const from = "test" in sample.from
    ? changeAnswer(1, { ...STATES[sample.from.test]!.over } as Partial<CodeChangeDetail>)
    : galleryChangeAnswers(CHANGE_NOW, me, WORKSPACE, seen)[GALLERY_CHANGE_KEYS.indexOf((sample.from as { gallery: any }).gallery)]!;
  const moved = NOW - sample.ago * HOUR - 3 * MIN - i * 7_000 - CHANGE_NOW;
  /** The one commit id the render gallery gives all its changes (lib/renderGalleryChanges). */
  const oldSha = "7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60718293";
  const place = TARGET_OF[repo]!;
  const swap = (v: string | number): string | number => {
    if (typeof v === "number") return v > CHANGE_NOW - 90 * DAY && v < CHANGE_NOW + DAY ? v + moved : v;
    if (v === VIEWER_ID || v === "u_me") return who._id;
    if (v === SES) return ses._id;
    if (v === "jx7abcd") return ses.short_id;
    if (v === DEC) return cardId(key);
    if (v === oldSha || v === SHA) return sha;
    if (v === BASE) return base;
    if (v === "r1" || v === `${from._id}run`) return runId(key);
    if (v === from._id) return id;
    if (v === "acme/app" || v === "gallery/changes") return repo;
    if (v === "web" || v === "backend") return v === "backend" ? "api" : from.reach && from.reach.targets.length > 1 ? "worker" : place;
    if (v === `team:${TEST_TEAM}`) return WORKSPACE;
    return v.replace(/dp-(\d+)/g, (_, n) => `dp-${1200 + i * 10 + (Number(n) % 10)}`).replace(/\bDana\b/g, "Sarah Chen").replace("7c1d2e3", sha.slice(0, 7)).replaceAll("Say why it stopped", title).replace(/^waiting (for a press|on main CI)/, `${place}: waiting $1`);
  };
  const c = rewrite(from, swap) as CodeChangeDetail;
  const task = sample.task ? { ...TASK_IDS[sample.task]!, short_id: sample.task } : null;
  const open = !c.landed_at && !c.closed_at;
  const writer = c.started_at ? { conversation_id: ses._id, short_id: ses.short_id, title: ses.title } : null;
  const files = filesFor(repo, i);
  const runs = c.runs.map((r) => ("private" in r ? r : dressRun(r, sample)));
  // The test's table says how far its deploy got and leaves the deploy itself running.
  for (const x of c.reach?.targets ?? []) if (x.deploy && x.state === "failed") Object.assign(x.deploy, { status: "failed", note: UNHEALTHY });
  const out: CodeChangeDetail = {
    ...c, _id: id, short_id: shortOf(key), user_id: who._id, owner: who.name, workspace: WORKSPACE, team_id: TEAM_ID,
    title, title_source: "writer", summary: sample.summary, summary_source: "writer", shared_words: { title, summary: sample.summary },
    repository: from.repository || c.started_at ? repo : undefined, branch: from.source === "checkout" || !c.started_at ? undefined : sample.branch,
    task, ...(task ? { task_id: task._id } : { task_id: undefined }), writer, runs,
    writers: c.writers.length > 1 ? c.writers : writer ? [{ ...writer, state: "idle", paths: files.map((f) => f.filename), path_count: files.length, created_at: c.created_at }] : [],
    commits: c.landed_at && !c.commits.length ? [{ sha, subject: title, at: c.landed_at }] : c.commits,
    ...(c.landed_at ? { landed_base_sha: base, landed_shas: [sha] } : {}),
    ...(c.pr_number ? { pr_number: number } : {}),
    ...(c.pr && !("private" in c.pr) ? { pr: { ...c.pr, _id: cid(`pull${key.replace(/_/g, "")}`), number, title, head_ref: sample.branch, author_github_username: who.handle } } : {}),
    ...(open && c.started_at && !c.pr_number && key !== "between_turns" ? { base_sha: base, head_sha: sha } : {}),
  };
  return addExtras(out, sample);
}

/** A run's stations as the change flow's graph names them, with the ones on the way to them that a table leaves out. */
function dressRun(run: CodeChangeRun, sample: Sample): CodeChangeRun {
  const name = (n?: string) => (n ? STATION[n] ?? n : n);
  const at = name(run.current_node_id);
  const said = new Map(run.node_statuses.map((n) => [name(n.node_id)!, { ...n, node_id: name(n.node_id)! }]));
  // Its session fixes what the round sent back; an answer it waits for came out of the reviewer's.
  const reached = Math.max(at === "brief" || at === "decide__decide" ? WAY.indexOf("verdicts") : -1, ...[...said.keys(), at ?? ""].map((n) => WAY.indexOf(n)));
  const start = run.created_at;
  const way = reached < 0 ? [] : WAY.slice(0, reached + (at === WAY[reached] || said.has(WAY[reached]!) ? 0 : 1)).filter((n) => !said.has(n))
    .map((node_id, i) => ({ node_id, status: "completed", outcome: "success", visits: 1, started_at: start + i * 20_000, completed_at: start + i * 20_000 + (node_id === "review" ? 9 * MIN : 15_000) }));
  const place = (n: { node_id: string }) => (WAY.indexOf(n.node_id) + 1 || WAY.length + 1);
  const nodes = [...way, ...said.values()].sort((a, b) => place(a) - place(b));
  const waiting = run.waiting_on_session;
  return { ...run, _id: runId(sample.key), current_node_id: at, node_statuses: nodes as CodeChangeRun["node_statuses"], ...(at === "brief" ? { review_verdict: { verdict: "changes", head_sha: run.ci_verdict?.head_sha ?? "", at: run.updated_at } } : {}), ...(run.gate_node_id ? { gate_node_id: name(run.gate_node_id) } : {}), ...(waiting && at ? { waiting_on_session: { ...waiting, node_id: at } } : {}) };
}

function addExtras(c: CodeChangeDetail, sample: Sample): CodeChangeDetail {
  const ago = (m: number) => c.updated_at - m * MIN;
  const run = c.runs.find((r): r is CodeChangeRun => !("private" in r));
  const note = (n: number, kind: "review" | "progress" | "note", text: string, author: string | null) => ({ _id: cid(`note${sample.key.replace(/_/g, "")}${n}`), kind, text, created_at: ago(n * 9), author, session: author ? null : (c.writer as any) });
  const finding = (n: number, content: string, over: object = {}) => ({ _id: cid(`finding${sample.key.replace(/_/g, "")}${n}`), content, resolved: false, created_at: ago(n * 4), ...over });
  const file = filesFor(c.repository ?? "", 3)[0]!.filename;
  switch (sample.key) {
    case "reverted": return { ...c, later: c.later.map((l) => ({ ...l, change: { short_id: shortOf("put_back"), title: sampleOf("put_back").title } })) };
    case "dropped": return { ...c, closed_by: c.user_id };
    case "shared_checkout": {
      const files = filesFor("acme/web", 2);
      const [a, b] = c.writers as any[];
      return { ...c, checkout_key: "acme-studio:~/src/web", base_sha: shaOf("passbase"), head_sha: shaOf("passhead"), writers: [{ ...a, conversation_id: SESSIONS.ui._id, short_id: SESSIONS.ui.short_id, title: "Name each setting by what it does", paths: files.slice(0, 1).map((f) => f.filename), path_count: 1 }, { ...b, conversation_id: SESSIONS.e2e._id, short_id: SESSIONS.e2e.short_id, title: "Save a setting when you leave it", paths: files.slice(1, 2).map((f) => f.filename), path_count: 1 }, { private: true }] };
    }
    case "live": c = { ...c, runs: [finishedRun(c, sample)] }; break;
  }
  switch (sample.extra) {
    case "findings": return { ...c, findings: [
      finding(1, "The wait is read from the clock twice, so a request on the boundary can be told to wait zero seconds.", { file_path: file, line_number: 23, severity: "important" }),
      finding(2, "Name the header in the test, so a rename fails it.", { file_path: file, line_number: 41, severity: "minor" }),
      finding(3, "The old helper has no callers left.", { file_path: file, line_number: 9, severity: "minor", resolved: true, disposition: "fixed" }),
    ] as CodeChangeDetail["findings"], notes: [note(1, "review", "Two things to fix before this lands. The rest reads well.", "Sarah Chen")] };
    case "notes": return { ...c, notes: [note(1, "progress", "Checked against last month's data on staging: 1,204 events, all signed, none refused.", null), note(3, "note", "Support wants this mentioned in Thursday's email.", "Priya Nair")] };
    case "asked": return { ...c, pr: { ...(c.pr as any), reviews: [
      { _id: cid("reviewasked"), by: PEOPLE.priya.handle, state: "changes_requested", at: NOW - 3 * HOUR, text: "Two receipts from one day show two headings when the reader is west of UTC. Group them by the reader's day." },
      { _id: cid("reviewpassed"), by: PEOPLE.sarah.handle, state: "approved", at: NOW - 4 * HOUR },
    ] } };
    case "others_card": return { ...c, decision: { ...(c.decision as any), asked_user_ids: [PEOPLE.sarah._id] } };
    case "asks_in_words": return { ...c, runs: run ? [{ ...run, waiting_on_session: rewriteAsk(run, c) }] : c.runs };
    case "resume": return { ...c, runs: run ? [{ ...run, stop_station: "ci", fail_reason: "Stopped: CI failed on this change: test-web, 2 of 418 tests", owed: { why: "Its session was told to ship it again", by: "session", ...(c.writer ? { session: c.writer as any } : {}) } }] : c.runs };
    case "waits": return { ...c, runs: run ? [{ ...run, owed: { why: "Waits for ct-4202", by: "blocked" } }] : c.runs };
    default: return c;
  }
}
const rewriteAsk = (run: CodeChangeRun, c: CodeChangeDetail) => ({ ...asked.waiting_on_session, node_id: run.current_node_id ?? "ci", conversation_id: (c.writer as any).conversation_id, since: run.updated_at });

/** The run behind a change that is live: each station it went through, with when and what it said. */
function finishedRun(c: CodeChangeDetail, sample: Sample): CodeChangeRun {
  const end = c.landed_at! + 6 * MIN;
  const sha = c.landed_sha!;
  const station = (node_id: string, from: number, to: number, result_preview?: string) => ({ node_id, status: "completed", outcome: "success", visits: 1, started_at: end - from * MIN, completed_at: end - to * MIN, ...(result_preview ? { result_preview } : {}) });
  return {
    _id: runId(sample.key), workflow_name: "change", status: "completed", user_id: c.user_id, created_at: end - 41 * MIN, updated_at: end, current_node_id: "exit",
    node_statuses: [station("pr", 41, 40), station("checks", 40, 40), station("ci", 40, 24, "418 tests passed, typecheck clean"), station("review", 40, 19), station("joined", 19, 19),
      station("verdicts", 19, 19, JSON.stringify({ next: "merge", ci: "green", review: "ship", why: "CI is green and the reviewer said ship" })), station("merge", 18, 6, JSON.stringify({ sha, pr: c.pr_number })), station("landed", 6, 6, sha.slice(0, 10)), station("deploy__wait", 6, 0, "api is live"), station("deploy__live", 0, 0)],
    ci_verdict: { green: true, head_sha: sha, at: end - 24 * MIN }, review_verdict: { verdict: "ship", head_sha: sha, at: end - 19 * MIN }, merge: { sha, at: end - 6 * MIN },
  };
}

export const CHANGES: ReadonlyArray<CodeChangeDetail> = SAMPLES.map(build);
const byRef = new Map(CHANGES.flatMap((c) => [[c.short_id, c], [c._id, c]] as const));
const rowOf = (c: CodeChangeDetail): CodeChangeRow => splitCodeChange(c, undefined, NOW).row;
const iOf = (c: CodeChangeDetail) => CHANGES.indexOf(c);
/** Where the listed ones stand, as the server's one read says it: an open one's newest run, a recent landing's reach. */
const STANDING = CHANGES.flatMap((c): CodeChangeStanding[] => (c.landed_at ? (NOW - c.landed_at < 7 * DAY ? [{ change_id: c._id, writers: c.writers, reach: c.reach, reach_read: c.reach_read, deploys: c.deploys }] : []) : c.closed_at ? [] : [{ change_id: c._id, writers: c.writers, run: c.runs[0] ?? null }]));

/** What the list pages back to: changes that shipped or closed weeks ago. */
const EARLIER = ["Email a receipt in the customer's language", "Let an owner download a year of invoices", "Hide test payments from the monthly total", "Say which card a refund goes back to", "Keep a filter when the page reloads", "Show the exchange rate on foreign invoices", "Merge two customers into one", "Send a reminder three days before an invoice is due", "Search invoices by amount", "Add a note to a refund"]
  .map((title, n): CodeChangeRow => {
    const at = NOW - (3 + n * 2) * DAY - n * HOUR, sha = shaOf(`earlier${n}`);
    const closed = n % 5 === 4;
    return { ...rowOf(CHANGES[0]!), _id: cid(`earlier${n}`), short_id: `chg-${1190 + n}`, user_id: Object.values(PEOPLE)[n % 5]!._id, title, summary: undefined, source: "branch", repository: n % 2 ? "acme/web" : "acme/billing", branch: title.toLowerCase().split(" ").slice(0, 3).join("-"),
      started_at: at - 5 * HOUR, created_at: at - 5 * HOUR, updated_at: at, ...(closed ? { closed_at: at } : { landed_at: at, landed_sha: sha, landed_shas: [sha] }) };
  });

const runs = CHANGES.flatMap((c) => c.runs.flatMap((r) => ("private" in r ? [] : [{ c, r }])));
export const runRow = ({ c, r }: { c: CodeChangeDetail; r: CodeChangeRun }) => ({
  ...r, workflow_id: GRAPH._id, workflow_name: "change", workflow_slug: "change", workflow_label: "Change", workspace: WORKSPACE, team_id: TEAM_ID, repository: c.repository, project_path: `/Users/alex/src/${c.repository?.split("/")[1]}`, takes_change: true, run_kind: "workflow",
  change_id: c._id, change_short_id: c.short_id, change_title: c.title, task_id: (c.task as any)?._id ?? null, task_short_id: (c.task as any)?.short_id ?? null, task_title: (c.task as any)?.title ?? null,
  spawner_conversation_id: (c.writer as any)?.conversation_id ?? null, primary_conversation_id: null, current_node_label: null, fail_reason: r.fail_reason ?? null, gate_prompt: null, gate_decision_short_id: (c.decision as any)?.short_id ?? null, gate_decision_status: r.gate_decision_status ?? null,
  pr: c.pr && !("private" in c.pr) ? { repository: c.repository, number: c.pr_number, first_head_sha: c.head_sha ?? "", head_sha: c.head_sha ?? "", at: r.created_at } : null,
});
const pulls = CHANGES.flatMap((c) => (c.pr && !("private" in c.pr) ? [{ c, pr: { ...c.pr, team_id: TEAM_ID, workspace: WORKSPACE, body: c.summary, linked_session_ids: [], head_sha: c.pr.head_sha } }] : []));
const cards = CHANGES.flatMap((c) => (c.decision && !("private" in c.decision) ? [card({ ...c.decision, conversation_id: sessionOf(SAMPLES[iOf(c)]!)._id, session_title: sessionOf(SAMPLES[iOf(c)]!).title, project_path: `/Users/alex/src/${c.repository?.split("/")[1]}`, user_id: c.user_id, created_at: c.decision.created_at, question: QUESTION(c), options: OPTIONS(c), workspace: WORKSPACE, team_id: TEAM_ID }) as any] : []));
function QUESTION(c: CodeChangeDetail) { return c.short_id === shortOf("asks") ? "Should a file in the old layout still be read after January?" : c.short_id === shortOf("your_card") ? "Ship late fees to every account?" : "Ship the new rounding before the December statements?"; }
function OPTIONS(c: CodeChangeDetail) { return c.short_id === shortOf("asks") ? [{ label: "Yes, for a year", description: "Old statements stay readable." }, { label: "No, refuse it", description: "One parser to look after." }] : [{ label: "Ship", description: "It goes out after the checks." }, { label: "No", description: "Nothing changes." }, { label: "Revise", description: "Say what to change." }]; }
for (const c of CHANGES) if (c.decision && !("private" in c.decision)) Object.assign(c.decision, { question: QUESTION(c), options: OPTIONS(c) });

const targets = ["acme/billing", "acme/web", "acme/gateway"].map((repository) => {
  const name = TARGET_OF[repository]!;
  const landed = CHANGES.filter((c) => c.repository === repository && c.reach?.targets.some((t) => t.deploy && t.target === name));
  const deploys = landed.flatMap((c) => c.reach!.targets.filter((t) => t.target === name && t.deploy).map((t) => ({
    _id: cid(`deploy${t.deploy!.short_id}`), client_key: t.deploy!.short_id, short_id: t.deploy!.short_id, status: t.deploy!.status, action: "deploy", rollback_of: null, sha: t.deploy!.sha, previous_sha: null, version: null, url: null, source: "cli",
    started_by: c.owner, note: t.deploy!.note ?? null, commits: 1, sessions: [{ conversation_id: sessionOf(SAMPLES[iOf(c)]!)._id, short_id: sessionOf(SAMPLES[iOf(c)]!).short_id, title: sessionOf(SAMPLES[iOf(c)]!).title, user_id: c.user_id }], commit_rows: [{ sha: c.landed_sha!, subject: c.title, author: c.owner ?? undefined, conversation_id: sessionOf(SAMPLES[iOf(c)]!)._id }],
    created_at: t.deploy!.at - 4 * MIN, live_at: t.deploy!.status === "live" ? t.deploy!.at : null, finished_at: ["live", "failed"].includes(t.deploy!.status) ? t.deploy!.at : null,
  }))).sort((a, b) => b.created_at - a.created_at);
  const live = deploys.find((d) => d.status === "live") ?? null;
  const open = deploys.find((d) => d.status === "running" || d.status === "requested") ?? null;
  const head = CHANGES.find((c) => c.repository === repository && c.short_id === shortOf("deploy_held"))?.landed_sha ?? landed[0]?.landed_sha ?? null;
  return target({ name, repository, live, open, history: deploys, publisher_user_id: me, queue: { commits: 2, head_sha: head } });
});

/** The public page's answer, worked out from the same facts the server reads (convex lib/codeChangeShared). */
function shared(c: CodeChangeDetail): SharedCodeChange {
  const facts = storedChangeFacts(c as any, { runs: c.runs as any, pr: c.pr as any, reach: c.reach, reach_read: c.reach_read, deploys: c.deploys } as any);
  const { stages, now } = changeLifecycle(facts);
  const live = c.reach?.state === "live" ? Math.max(...c.reach.targets.map((x) => x.deploy?.at ?? 0)) : 0;
  return {
    short_id: c.short_id, title: c.title, summary: c.summary ?? null, created_at: c.created_at, started_at: c.started_at ?? null, landed_at: c.landed_at ?? null, closed_at: c.closed_at ?? null, reverted_at: c.reverted_at ?? null,
    ...(live ? { live_at: live } : {}), ...(now.since && (now.state === "failed" || now.state === "stopped") ? { stopped_at: now.since } : {}),
    stages: stages.map((x) => { const note = publicNote(x, facts); return { id: x.id, label: x.label, state: x.state, ...(note ? { note } : {}) }; }),
    now: { stage: now.stage, state: now.state, word: publicWord(now.word), tone: now.tone, since: now.since },
  };
}

const GUIDE = { summary: "Read the schedule first, then what ends it.", steps: [
  { title: "The schedule", why: "One function decides the wait, so the page and the queue agree on when the next try is.", file: "src/webhooks/retry.ts", start: 22, end: 24 },
  { title: "What ends it", why: "A 410 means the endpoint is gone. Trying again can never work.", file: "src/webhooks/retry.ts", start: 14, end: 19 },
] };

const codeAt = (head: string) => CHANGES.find((c) => c.head_sha === head || c.landed_sha === head);
const by = (answer: string, fallback: (a: any) => unknown, own: (a: any) => unknown) => ({ [answer]: (a: any) => { const said = own(a); return said === undefined ? fallback(a) : said; } });
const DOCS_ANSWERS = docsAnswers({ quietBell: true });
const acme = (name: string) => DOCS_ANSWERS[name] ?? (() => null);

/** The reads of the gallery. `server` changes how the list's own read answers, for the pages that show that. */
export function answersFor(server: View["server"]): AcmeAnswers {
  const failed = () => { throw new Error("The sample server refused this read"); };
  const listed = (value: () => unknown): unknown => (server === "cold" ? undefined : server === "failed" ? failed() : value());
  const none = server === "empty";
  const quiet = !!server;
  return {
    ...DOCS_ANSWERS,
    "codeChanges:list": () => listed(() => (none ? [] : CHANGES.map(rowOf))),
    "codeChanges:standing": () => listed(() => (none ? [] : STANDING)),
    "codeChanges:finished": (a) => listed(() => ({ page: none ? [] : EARLIER.filter((r) => (a?.how === "closed") === !!r.closed_at && (!a?.repository || r.repository === a.repository)), isDone: true, continueCursor: "" })),
    "codeChanges:get": (a) => {
      const ref = String(a?.ref ?? "").toLowerCase();
      if (ref === "chg-1237") return failed();
      if (ref === "chg-1238") return undefined;
      return byRef.get(ref) ?? EARLIER.filter((r) => r.short_id === ref || r._id === ref).map((r) => ({ ...changeAnswer(1), ...r, runs: [], reach_read: "none", deploys: false }))[0] ?? null;
    },
    "codeChanges:forTask": (a) => CHANGES.filter((c) => c.task_id === a?.task || (c.task as any)?.short_id === a?.task).map(rowOf),
    "codeChanges:forConversation": (a) => CHANGES.filter((c) => (c.writer as any)?.conversation_id === a?.conversation_id).map(rowOf),
    "codeChanges:landedAs": (a) => CHANGES.filter((c) => c.landed_sha && ((a?.shas ?? []) as string[]).includes(c.landed_sha)).map(rowOf),
    "codeChanges:getShared": (a) => { const c = byRef.get(shortOf(String(a?.share_token ?? "").replace("sample-", ""))); return c ? shared(c) : null; },
    "deployReach:get": (a) => {
      const c = CHANGES.find((x) => x.landed_sha && String(a?.ref).endsWith(`@${x.landed_sha}`)) ?? CHANGES.find((x) => x.landed_at && x.pr_number && String(a?.ref).endsWith(`#${x.pr_number}`));
      if (c?.reach_read === "unreadable") return failed();
      return c?.reach ? { _id: a.ref, ref: a.ref, ...c.reach } : null;
    },
    "deployTargets:view": () => ({ team_id: TEAM_ID, targets: quiet ? [] : targets, productions: targets.map((x) => ({ repository: x.repository, pause: null, can_pause: true, can_lift: true })) }),
    "deployRefs:recentStamp": () => "",
    "deployRefs:recentForTeam": () => [],
    "checkouts:forTeam": () => [],
    "workflow_runs:shippingRuns": () => ({ runs: quiet ? [] : runs.filter(({ c, r }) => !c.closed_at && (r.status === "running" || r.status === "paused" || (!c.landed_at && r.status !== "completed"))).map(runRow), shippers: runs.filter(({ c }) => c.landed_at).map(({ c, r }) => ({ run_id: r._id, user_id: c.user_id, spawner_conversation_id: null, merged_sha: c.landed_sha })) }),
    ...by("workflow_runs:graphOfRun", acme("workflow_runs:graphOfRun"), (a) => (runs.some(({ r }) => r._id === a?.run_id) ? GRAPH : undefined)),
    ...by("workflow_runs:get", acme("workflow_runs:get"), (a) => { const x = runs.find(({ r }) => r._id === a?.id); return x && runRow(x); }),
    "workflow_runs:forTask": (a) => runs.filter(({ c }) => c.task_id === a?.task_id).map(runRow),
    ...by("pull_requests:getPRsForTimeline", acme("pull_requests:getPRsForTimeline"), (a) => (quiet ? [] : String(a?.repository ?? "").startsWith("acme/") ? pulls.filter((x) => x.c.repository === a.repository).map((x) => x.pr) : undefined)),
    ...by("pull_requests:webGet", acme("pull_requests:webGet"), (a) => { const x = pulls.find((y) => y.pr._id === a?.id); return x && { ...x.pr, files: filesFor(x.c.repository!, iOf(x.c)), files_synced_at: x.pr.updated_at }; }),
    "repos:canBrowse": (a) => a?.repository !== "acme/keys",
    "repos:ensureCompare": () => ({ requested: false }),
    "repos:getCompare": (a) => {
      const c = codeAt(String(a?.head));
      if (!c || c.short_id === shortOf("code_failed")) return null;
      return { ahead_by: 1, behind_by: 0, total_commits: 1, status: "ahead", commits: [{ sha: a.head, message: c.title, author_name: c.owner ?? "", timestamp: c.updated_at }], files: c.checkout_key ? filesFor("acme/web", 2) : filesFor(c.repository!, iOf(c)) };
    },
    ...by("commits:getCommitBySha", acme("commits:getCommitBySha"), (a) => { const c = CHANGES.find((x) => x.landed_sha === a?.sha); return c && { _id: cid(`commit${iOf(c)}`), sha: c.landed_sha, repository: c.repository, team_id: TEAM_ID, branch: "main", message: c.title, author_name: c.owner, timestamp: c.landed_at, files: filesFor(c.repository!, iOf(c)) }; }),
    ...by("sessionDecisions:getWithDoc", acme("sessionDecisions:getWithDoc"), (a) => { const d = cards.find((x) => x._id === a?.decision_id || x.short_id === a?.decision_id); return d && { decision: d }; }),
    "sessionDecisions:getWithDocMany": (a) => ((a?.decision_ids ?? []) as string[]).flatMap((id) => { const d = cards.find((x) => x._id === id); const said = d ? { decision: d } : (acme("sessionDecisions:getWithDoc")({ decision_id: id }) as object | null); return said ? [said] : []; }),
    "sessionDecisions:listForUser": () => [...(acme("sessionDecisions:listForUser")({}) as any[] ?? []), ...cards.filter((d) => d.asked_user_ids.includes(me))],
    ...by("taskEvidence:get", acme("taskEvidence:get"), (a) => (a?.task_id === TASK_IDS["ct-4201"]!._id || a?.task_id === "ct-4201" ? { _id: TASK_IDS["ct-4201"]!._id, stations: [], docs: [], images: [], change_guide: GUIDE } : undefined)),
  };
}

const MESSAGES = () => {
  const at = (m: number) => NOW - m * MIN;
  const id = shortOf;
  return [
    { _id: "sample-m1", role: "user", content: "Where did the webhook work get to? I need to tell support something before lunch.", timestamp: at(9) },
    { _id: "sample-m2", role: "assistant", timestamp: at(8), content: [
      `Signing went out this morning in ${id("live")}, so every delivery can be checked by the endpoint that gets it. The retries are next: ${id("checking")} is at its checks, and ${id("reviewing")} is what shows them on the dashboard. Neither needs anything from you.`,
      `The gateway is slower. A reviewer found that a request on the boundary was told to wait zero seconds, so ${id("fixing")} went back to its session. ${id("rolled_back")} was rolled back an hour ago because account names went stale, and ${id("deploy_failed")} did not get out at all.`,
      "One thing is yours, and nothing moves on it until you say:", id("your_card"),
      "And this is the one to tell support about:", id("live"),
      `One idea is closed: ${id("dropped")}.`,
    ].join("\n\n") },
    { _id: "sample-m3", role: "user", content: `Good. Is ${id("deploying_two")} out yet?`, timestamp: at(3) },
    { _id: "sample-m4", role: "assistant", timestamp: at(2), content: `Half of it. The API has it and the worker is getting it now.\n\n${id("deploying_two")}` },
  ];
};

/** Puts the samples' own rows in the store, once the Acme world is there. */
export function seedSamples(s: any) {
  s.syncTable("sessionDecisions", cards.filter((d) => d.asked_user_ids.includes(me)), { isDelta: true });
  const held = Object.values(s.tasks) as any[];
  const tasks = Object.entries(TASK_IDS).map(([short_id, { like, ...t }]) => ({ ...held.find((x) => x.short_id === like), ...t, short_id, conversation_ids: [], comments: [], created_from_conversation_id: undefined, blocked_by: [], activeSession: null }));
  s.syncTable("tasks", tasks, { isDelta: true });
  s.syncTable("workflows", [GRAPH], { isDelta: true });
  // Each sample's session opens, holding the request it started from and its last word.
  const { thread_state: _, thread_state_status: __, thread_state_at: ___, ...rest } = s.sessions[SESSIONS.audit._id];
  const like = { ...rest, agent_type: "claude_code" };
  s.syncRecord("conversations", REFERENCES, { ...like, _id: REFERENCES, short_id: "jx7r5dw", title: "What went out today", session_id: `${REFERENCES}-sess`, project_path: "/Users/alex/src/billing", updated_at: NOW });
  s.syncRecord("sessions", REFERENCES, { ...like, _id: REFERENCES, short_id: "jx7r5dw", title: "What went out today", session_id: `${REFERENCES}-sess`, project_path: "/Users/alex/src/billing", updated_at: NOW });
  s.applyTailMessages(REFERENCES, 0, MESSAGES() as any, null);
  for (const x of SAMPLES) {
    const { _id, short_id, title } = sessionOf(x);
    const at = NOW - x.ago * HOUR;
    s.syncRecord("conversations", _id, { ...like, _id, short_id, title, session_id: `${_id}-sess`, project_path: `/Users/alex/src/${x.repo.split("/")[1]}`, updated_at: at });
    s.applyTailMessages(_id, 0, [
      { _id: `${_id}1`, role: "user", content: `${x.title}. ${x.summary}`, timestamp: at - 40 * MIN },
      { _id: `${_id}2`, role: "assistant", content: `It is written and its tests pass. It goes to main as ${shortOf(x.key)}.`, timestamp: at - 12 * MIN },
    ] as any, null);
  }
}
const REFERENCES = cid("references");
/** A view's address in the app: `{run:x}` is a sample's run, `{references}` the session whose messages name changes. */
export const pathOf = (view: View) => view.path.replace(/\{run:(\w+)\}/, (_, k) => runId(k)).replace("{references}", REFERENCES);
