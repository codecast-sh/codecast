// The render gallery's code changes (lib/renderGallery.ts): `chg-N` in every place docs/architecture/changes.md CH2 can
// put one, as the server would send it, with the messages that name them. Each run state has one, then the states no run
// makes: a pull request's own, a landing read back from its deploys, a revert and a drop. Ids start with
// "gallery", so no server answer drops one and `--clear` takes them all out. Pure and free of the `@/` alias: the
// phone's bundle and tests import it through the gallery.
import type { CodeChangeDetail, CodeChangePull, CodeChangeRun } from "@codecast/shared/contracts/codeChange";
import type { DeployReach, ReachDeploy, TargetReach } from "@codecast/shared/contracts/deployReach";
import type { ChangeRunState } from "@codecast/shared/changeLifecycle";
import { splitCodeChange } from "./changes/record";

const MIN = 60_000;
const REPO = "gallery/changes";
const SHA = "7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60718293";
const FIRST = 90101;

/** What a run state's row is called here; the rest name what no run says. */
export type GalleryChangeKey = ChangeRunState
  | "needs_review" | "changes_asked" | "checks_failed" | "ready" | "conflicts" | "draft"
  | "reach_waiting" | "reach_queued" | "reach_going_out" | "reach_live" | "reach_failed" | "rolled_back" | "landed"
  | "reverted" | "dropped" | "private_run" | "unread" | "pass";

type Seen = { viewer: string; conversation: string; decision: { id: string; short: string }; ask: { id: string; short: string } };
type Case = { key: GalleryChangeKey; title: string; make: (now: number, seen: Seen, id: string) => Partial<CodeChangeDetail> };

const station = (node_id: string, status: string, started_at: number, over: Partial<CodeChangeRun["node_statuses"][number]> = {}) => ({ node_id, status, visits: 1, started_at, ...(status === "completed" ? { completed_at: started_at + MIN } : {}), ...over });
const run = (id: string, seen: Seen, now: number, over: Partial<CodeChangeRun>): CodeChangeRun => ({
  _id: `${id}run`, workflow_name: "change", status: "running", user_id: seen.viewer, created_at: now - 40 * MIN, updated_at: now - 2 * MIN, node_statuses: [], ...over,
});
/** A run at one station, past the checks and the review when it is a later one. */
const at = (id: string, seen: Seen, now: number, node: string, over: Partial<CodeChangeRun> = {}, line: Partial<CodeChangeRun["node_statuses"][number]> = {}) => {
  const later = !/^(ci|review)/.test(node);
  const past = later ? [station("ci", "completed", now - 30 * MIN), station("review", "completed", now - 20 * MIN)] : [];
  return run(id, seen, now, {
    current_node_id: node, node_statuses: [...past, station(node, "running", now - 6 * MIN, line)],
    ...(later ? { ci_verdict: { green: true, head_sha: SHA, at: now - 25 * MIN }, review_verdict: { verdict: "ship", head_sha: SHA, at: now - 15 * MIN } } : {}), ...over,
  });
};
const ended = (id: string, seen: Seen, now: number, node: string, fail_reason: string, over: Partial<CodeChangeRun> = {}) =>
  at(id, seen, now, node, { status: "failed", fail_reason, ...over }, { status: "failed" });
/** A landing on the record, and the run that made it. */
const onMain = (now: number) => ({ landed_at: now - 18 * MIN, landed_sha: SHA, landed_shas: [SHA], reach_read: "read" as const });
const merged = (now: number) => ({ merge: { sha: SHA, at: now - 18 * MIN } });

const pull = (number: number, now: number, over: Partial<CodeChangePull> = {}): CodeChangePull => ({
  _id: `gallerychangepull${number}`, repository: REPO, number, title: "", state: "open", head_ref: `gallery/pr-${number}`, base_ref: "main", head_sha: SHA,
  created_at: now - 90 * MIN, updated_at: now - 5 * MIN, checks_state: "success", mergeable_state: "clean", ...over,
});
const fromPull = (number: number, over: Partial<CodeChangePull> = {}) => (now: number): Partial<CodeChangeDetail> => ({ source: "pr", pr_number: number, branch: `gallery/pr-${number}`, pr: pull(number, now, over) });

const target = (name: string, state: TargetReach["state"], at: number, short: string, status: ReachDeploy["status"]): TargetReach => ({ target: name, state, deploy: state === "waiting" ? null : { short_id: short, status, sha: SHA, at, url: null }, now: null });
const reached = (state: DeployReach["state"], targets: (now: number) => TargetReach[]) => (now: number): Partial<CodeChangeDetail> => ({ ...onMain(now), reach: { state, sha: SHA, targets: targets(now) } });

const CASES: ReadonlyArray<Case> = [
  { key: "not_started", title: "Name every export by its account", make: () => ({ source: "named", started_at: undefined, branch: undefined, runs: [] }) },
  { key: "starting", title: "Keep a folded thread folded", make: (now, s, id) => ({ runs: [run(id, s, now, { status: "pending", created_at: now - MIN })] }) },
  { key: "checking", title: "Send the weekly digest at the reader's morning", make: (now, s, id) => ({ runs: [at(id, s, now, "ci")] }) },
  { key: "reviewing", title: "Read the export key from one place", make: (now, s, id) => ({ runs: [at(id, s, now, "review")] }) },
  { key: "fixing", title: "Stop a retry from sending twice", make: (now, s, id) => ({ runs: [at(id, s, now, "review", { waiting_on_session: { node_id: "review", conversation_id: s.conversation, since: now - 9 * MIN } })] }) },
  { key: "asks", title: "Round invoices the way the bank does", make: (now, s, id) => ({
    runs: [at(id, s, now, "review", { waiting_on_session: { node_id: "review", conversation_id: s.conversation, since: now - 9 * MIN, blocked: true } })],
    decision: { _id: s.ask.id, short_id: s.ask.short, question: "Keep the old parser for a release as a fallback?", status: "pending", options: [{ label: "Keep it" }, { label: "Delete now" }], asked_user_ids: [s.viewer], created_at: now - MIN },
  }) },
  { key: "gate", title: "Put the mobile renderer behind a flag", make: (now, s, id) => ({
    runs: [at(id, s, now, "decide__decide", { status: "paused", gate_node_id: "decide__decide", gate_decision_id: s.decision.id, gate_decision_status: "pending" })],
    decision: { _id: s.decision.id, short_id: s.decision.short, question: "Ship the mobile renderer behind a flag?", status: "pending", options: [{ label: "Ship now" }, { label: "Flag it" }], asked_user_ids: [s.viewer], created_at: now - 2 * MIN },
  }) },
  { key: "landing", title: "Load the board from the disk first", make: (now, s, id) => ({ runs: [at(id, s, now, "land__ship")] }) },
  { key: "in_line", title: "Drop the second copy of the time zone table", make: (now, s, id) => ({ runs: [at(id, s, now, "land__ship", { lease_place: { holds: false, since: now - 6 * MIN, position: 3 } })] }) },
  { key: "main_red", title: "Show who is typing in a direct message", make: (now, s, id) => ({ runs: [at(id, s, now, "land__wait_main")] }) },
  { key: "handed", title: "Raise the upload limit to 200 MB", make: (now, s, id) => ({ runs: [at(id, s, now, "handed", { status: "completed", node_statuses: [station("ci", "completed", now - 30 * MIN), station("merge", "failed", now - 8 * MIN, { result_preview: "Merge is @release's: handed to it. @release's merge is off." })] })] }) },
  { key: "landing_unknown", title: "Count a merged cell once", make: (now, s, id) => ({ runs: [ended(id, s, now, "land__ship", "It is not known whether this run landed: the push was cut off")] }) },
  { key: "stopped", title: "Keep the search box's text on a reload", make: (now, s, id) => ({ runs: [ended(id, s, now, "ci", "Stopped: CI never reported", { stop_station: "ci" })] }) },
  { key: "machine_died", title: "Warn before a draft is thrown away", make: (now, s, id) => ({ runs: [ended(id, s, now, "review", "hand review killed after 30m at review (it showed no work for 30m)")] }) },
  { key: "cancelled", title: "Move the filters under the title", make: (now, s, id) => ({ runs: [ended(id, s, now, "review", "Cancelled by user (Dana)")] }) },
  { key: "deploy_held", title: "Turn off the old webhook address", make: (now, s, id) => ({ ...onMain(now), reach_read: "none", runs: [at(id, s, now, "deploy__wait", merged(now), { result_preview: "waiting for a press" })] }) },
  { key: "deploy_waiting", title: "Use the short month in date chips", make: (now, s, id) => ({ ...onMain(now), reach_read: "none", runs: [at(id, s, now, "deploy__wait", merged(now), { result_preview: "waiting on main CI at 7c1d2e3" })] }) },
  { key: "deploying", title: "Answer a slow page with its last copy", make: (now, s, id) => ({ ...onMain(now), reach_read: "none", runs: [at(id, s, now, "deploy__wait", merged(now), { result_preview: "going out in dp-90002" })] }) },
  { key: "deploy_failed", title: "Read fonts from our own host", make: (now, s, id) => ({ ...onMain(now), reach_read: "none", runs: [ended(id, s, now, "deploy__failed", "Stopped: The deploy that carried this change failed", merged(now))] }) },
  { key: "live", title: "Open a call on the line that was cited", make: (now, s, id) => ({ ...onMain(now), reach_read: "none", runs: [at(id, s, now, "deploy__wait", { status: "completed", current_node_id: "exit", ...merged(now) }, { status: "completed" })] }) },
  { key: "deployed_unseen", title: "Tell a screen reader the row moved", make: (now, s, id) => ({ ...onMain(now), reach_read: "none", runs: [at(id, s, now, "deploy__wait", { status: "completed", current_node_id: "unverified", ...merged(now) }, { status: "completed" })] }) },
  { key: "nothing_deploys", title: "Say how a schedule reads in the guide", make: (now, s, id) => ({ ...onMain(now), deploys: false, runs: [at(id, s, now, "deploy__wait", { status: "completed", current_node_id: "nodeploy", ...merged(now) }, { status: "completed" })] }) },

  { key: "needs_review", title: "Keep a pinned row at the top", make: fromPull(811, { review_decision: "review_required" }) },
  { key: "changes_asked", title: "Group receipts by the day they arrived", make: (now) => fromPull(812, { review_decision: "changes_requested", reviews: [{ _id: "review1", by: "priya-nair", state: "changes_requested", at: now - 180 * MIN, text: "Two receipts from one day show two headings when the time zone is behind UTC. Group by the reader's day." }] })(now) },
  { key: "checks_failed", title: "Sort names without their accents", make: fromPull(813, { checks_state: "failure", checks: [{ name: "test-web", status: "completed", conclusion: "failure" }] }) },
  { key: "ready", title: "Close the menu on a second press", make: fromPull(814, { review_decision: "approved", checks: [{ name: "test-web", status: "completed", conclusion: "success" }] }) },
  { key: "conflicts", title: "Rename the inbox divider", make: fromPull(815, { review_decision: "approved", mergeable_state: "dirty" }) },
  { key: "draft", title: "Try a denser table", make: fromPull(816, { draft: true, checks_state: undefined }) },

  { key: "reach_waiting", title: "Cut the export's memory in half", make: reached("waiting", (now) => [target("web", "waiting", now, "", "requested")]) },
  { key: "reach_queued", title: "Show the time a message was edited", make: reached("queued", (now) => [target("web", "queued", now - 4 * MIN, "dp-90008", "requested")]) },
  { key: "reach_going_out", title: "Let a table scroll by itself", make: reached("going_out", (now) => [target("backend", "live", now - 12 * MIN, "dp-90003", "live"), target("web", "going_out", now - 6 * MIN, "dp-90002", "running")]) },
  { key: "reach_live", title: "Play a clip from the second it names", make: reached("live", (now) => [target("backend", "live", now - 12 * MIN, "dp-90003", "live"), target("web", "live", now - 9 * MIN, "dp-90007", "live")]) },
  { key: "reach_failed", title: "Retry a lost upload once", make: reached("failed", (now) => [target("web", "failed", now - 7 * MIN, "dp-90005", "failed")]) },
  { key: "rolled_back", title: "Cache the workspace list", make: reached("rolled_back", (now) => [target("worker", "rolled_back", now - 7 * MIN, "dp-90009", "live")]) },
  { key: "landed", title: "Fix three links in the guide", make: (now) => ({ ...onMain(now), deploys: false }) },
  { key: "reverted", title: "Paint the row while it drags", make: (now) => ({ ...onMain(now), reverted_at: now - 5 * MIN, reverted_sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", later: [{ kind: "reverted", sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", at: now - 5 * MIN, change: { short_id: "chg-90139", title: "Put the row back" } }] }) },
  { key: "dropped", title: "Add a second search box", make: (now, s, id) => ({ closed_at: now - 5 * MIN, closed_by: s.viewer, closed_note: "One box finds both.", runs: [ended(id, s, now, "review", "Cancelled by user (Dana)")] }) },
  { key: "private_run", title: "Let a guest open a shared page", make: () => ({ runs: [{ private: true, live: true }], writers: [{ private: true }] }) },
  { key: "unread", title: "Read the week from the reader's calendar", make: () => ({}) },
  { key: "pass", title: "Four sessions' edits to the settings page", make: (now, s, id) => ({
    source: "checkout", branch: undefined, checkout_key: "gallery-device:~/code/gallery", runs: [at(id, s, now, "ci")],
    writers: [writer(s, "Name each setting by what it does", "working", 6), writer({ ...s, conversation: "gallerywriter2" }, "Save on blur", "finished", 3), { private: true }],
  }) },
];

function writer(seen: Seen, title: string, state: "working" | "idle" | "finished", files: number) {
  return { conversation_id: seen.conversation, title, state, paths: [], path_count: files, created_at: 0 };
}

const shortOf = (i: number) => `chg-${FIRST + i}`;
const idOf = (i: number) => `gallerychange${String(FIRST + i)}`;
/** Each state's `chg-N`. */
export const GALLERY_CHANGES = Object.fromEntries(CASES.map((c, i) => [c.key, shortOf(i)])) as Record<GalleryChangeKey, string>;
/** `chg-N` in the order they are drawn. */
export const GALLERY_CHANGE_KEYS = CASES.map((c) => c.key);
/** The task that carried `checking`'s run, a task a change is for, and a change nobody can read. */
export const GALLERY_CHANGE_TASKS = { carrier: "ct-90101", forTask: "ct-90102" } as const;
export const GALLERY_UNKNOWN_CHANGE = "chg-99999999";

/** Every change as `codeChanges.get` answers it. */
export function galleryChangeAnswers(now: number, viewer: string, workspace: string, seen: Omit<Seen, "viewer">): CodeChangeDetail[] {
  const s: Seen = { viewer, ...seen };
  return CASES.map(({ key, title, make }, i) => {
    const id = idOf(i);
    const task = key === "gate" || key === "reach_live" ? { _id: "gallerychangetask2", short_id: GALLERY_CHANGE_TASKS.forTask, title: "Everyone reads messages the same way", status: "in_progress" } : null;
    return {
      _id: id, short_id: shortOf(i), user_id: viewer, workspace, title, title_source: "writer", source: "session", repository: REPO, branch: `gallery/${key.replace(/_/g, "-")}`,
      summary: "What a person sees is the same everywhere it is drawn. Nothing else on the page moves.", summary_source: "writer",
      started_at: now - 60 * MIN, created_at: now - 60 * MIN - i, updated_at: now - 2 * MIN - i, ...(task ? { task_id: task._id } : {}),
      task, owner: null, writer: { conversation_id: s.conversation, title: "Change states" }, asked_by: null, writers: [writer(s, "Change states", "idle", 4)],
      pr: null, runs: [], notes: [], findings: [], decision: null, reach: null, reach_read: "none", deploys: true, commits: [], later: [],
      ...make(now, s, id),
    };
  });
}

/** The same as the store's rows: `unread` has its record alone, as a list sends one nobody has opened. */
export function galleryChangeRecords(now: number, viewer: string, workspace: string, seen: Omit<Seen, "viewer">) {
  const split = galleryChangeAnswers(now, viewer, workspace, seen).map((answer) => splitCodeChange(answer, undefined, now));
  const task = (id: string, short_id: string, title: string, over: Record<string, unknown> = {}) => ({ _id: id, short_id, title, status: "in_progress", priority: "medium", user_id: viewer, workspace, created_at: now - 60 * MIN, updated_at: now - 3 * MIN, ...over });
  return {
    codeChanges: split.map((x) => x.row),
    codeChangeDetails: split.filter((x) => x.detail.short_id !== GALLERY_CHANGES.unread).map((x) => x.detail),
    tasks: [
      task("gallerychangetask1", GALLERY_CHANGE_TASKS.carrier, "Send the weekly digest at the reader's morning", { carrier_of: idOf(GALLERY_CHANGE_KEYS.indexOf("checking")) }),
      task("gallerychangetask2", GALLERY_CHANGE_TASKS.forTask, "Everyone reads messages the same way"),
    ],
  };
}

const id = (key: GalleryChangeKey) => GALLERY_CHANGES[key];

/** What the agent wrote: a pill in a sentence for every state, one alone on its line, a task that carried one, one nobody can read. */
export const GALLERY_CHANGES_TEXT = [
  "## Code changes",
  "A change in every place it can be, each named in a sentence:",
  ...GALLERY_CHANGE_KEYS.map((key) => `- ${key.replace(/_/g, " ")}: ${id(key)} is where it stands now.`),
  "",
  "Alone on its line a change is a card. This one asks for an answer:",
  "",
  id("gate"),
  "",
  "This one is out:",
  "",
  id("reach_live"),
  "",
  `Two on one line are pills: ${id("checking")} and ${id("reach_failed")}. The task that carried a run draws as its change (${GALLERY_CHANGE_TASKS.carrier}), and one nobody can read keeps its id (${GALLERY_UNKNOWN_CHANGE}).`,
].join("\n");

/** Every `cast change` verb, as the CLI prints it (packages/cli/src/changeCommand.ts). */
export const GALLERY_CHANGE_COMMANDS: ReadonlyArray<{ command: string; output: string }> = [
  { command: 'cast change create "Keep a pinned row at the top" --summary "A pinned row stays first when the list is sorted." --task ct-90102', output: `ok Created ${id("needs_review")}: Keep a pinned row at the top` },
  { command: `cast change show ${id("fixing")}`, output: `${id("fixing")} Stop a retry from sending twice\n   Now     fixing (check)\n   Stages  work done · check back · land · deploy · live\n   Code    ${REPO} gallery/fixing` },
  { command: "cast change ls --mine", output: `${id("checking")}  checking  Send the weekly digest at the reader's morning\n   ${REPO} gallery/checking\n${id("gate")}  your call  Put the mobile renderer behind a flag\n   ${REPO} gallery/gate\n${id("reach_live")}  live  Play a clip from the second it names\n   ${REPO} gallery/reach-live` },
  { command: `cast change link ${id("needs_review")} --task ${GALLERY_CHANGE_TASKS.forTask}`, output: `ok ${id("needs_review")}: for ${GALLERY_CHANGE_TASKS.forTask} · ${REPO} gallery/pr-811` },
  { command: `cast change edit ${id("needs_review")} --title "Keep a pinned row first" --summary "A pinned row stays first however the list is sorted."`, output: `ok ${id("needs_review")}: Keep a pinned row first` },
  { command: `cast change note ${id("fixing")} "The retry shares its key with the first send, so the provider drops the second." -t blocker`, output: `ok Noted on ${id("fixing")}` },
  { command: `cast change note -t blocker ${id("stopped")} "CI never reported."`, output: `ok Noted on ${id("stopped")}` },
  { command: `cast change link --no-task ${id("ready")}`, output: `ok ${id("ready")}: for no task · ${REPO} gallery/pr-814` },
  { command: `cast change link ${id("reviewing")} --branch gallery/reviewing --pr=817 --repo ${REPO}`, output: `ok ${id("reviewing")}: ${REPO} gallery/reviewing #817` },
  { command: `cast change drop ${id("dropped")} --note "One box finds both."`, output: `ok Dropped ${id("dropped")}\n   closed ${REPO}#809` },
  { command: "cast change switch minting on", output: "ok minting is on" },
  { command: `cast change show ${GALLERY_UNKNOWN_CHANGE}`, output: `error: ${GALLERY_UNKNOWN_CHANGE} not found` },
];
