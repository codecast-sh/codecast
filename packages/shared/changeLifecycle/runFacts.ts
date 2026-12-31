// A flow run as its change reads it (docs/architecture/changes.md CH2, CH5):
// which row of the run-state table it is in, the stage its station belongs to,
// and who it waits on. Read from the run row alone, with no graph, so the
// server, the CLI and a public share say what a page with the graph says. A
// caller that knows more (the graph's resume, a holder's name, the card the
// session asked with) passes it as the reader. Only what the run recorded is
// claimed. Pure, with relative imports only.
import { stationLeasePlace, type LeasePlace } from "../contracts/leasePlace";
import { machineDeathOf, machineDeathPhrase, machineDeathWords } from "../contracts/lineWords";
import { handedRole, handedUnmerged, MERGE_OFF, mergeOffIn, mergeOffRole } from "../contracts/mergeOff";
import { canAnswer, deployHold, gateOpen, isFixStation, landedSha, LIVE_RUN_STATUSES, shipStageOfNode, whoWords, type GateDecision } from "../contracts/shipRun";
import type { OwedBy } from "../contracts/codeChange";
import type { ShipStage } from "../contracts/sessionActivity";
import type { ChangeRunFacts, ChangeStageId } from "./lifecycle";

type Station = {
  node_id: string;
  status?: string;
  outcome?: string | null;
  visits?: number;
  result_preview?: string | null;
  started_at?: number;
  completed_at?: number;
  /** The session a station ran as: the stored id, or the row a feed laid on in its place. */
  session_id?: string | null;
  session?: unknown;
};

/** A workflow_runs row, as much of it as a change reads. */
export type ChangeRunRow = {
  status: string;
  current_node_id?: string | null;
  current_node_label?: string | null;
  created_at?: number;
  updated_at?: number;
  fail_reason?: string | null;
  node_statuses?: ReadonlyArray<Station> | null;
  waiting_on_session?: { node_id: string; conversation_id?: string; since?: number; blocked?: boolean } | null;
  gate_prompt?: string | null;
  gate_decision_id?: string | null;
  gate_decision_status?: string | null;
  gate_node_id?: string | null;
  lease_place?: LeasePlace | null;
  merge?: { sha?: string | null; at?: number } | null;
  /** The station a stop says to resume it at (flowStops.ts). */
  stop_station?: string | null;
  /** Its resumes after its machine killed it: the station the server resumes it at (machineDeaths.ts). */
  machine_tries?: { station: string } | null;
  ci_verdict?: { green: boolean } | null;
  review_verdict?: { verdict: string } | null;
  /** The record of a stop whose change is still to ship (convex owedChanges.ts): the row's own, or what a feed read of it (`by`). */
  owed?: OwedRecord | null;
  /** When the row's own record is looked at again; none once it is settled. */
  owed_look_at?: number;
};

type OwedRecord = { why: string; by?: OwedBy; step?: "restart" | "blocked" | "session" | "takeover"; asked?: string; asked_at?: number; handed_at?: number };

/** Who has a change whose run stopped, or null once nothing is owed. */
export function owedBy(run: Pick<ChangeRunRow, "owed" | "owed_look_at">): OwedBy | null {
  const o = run.owed;
  if (!o) return null;
  if (o.by) return o.by;
  if (!o.step || !run.owed_look_at) return null;
  if (o.step === "blocked") return "blocked";
  if (o.handed_at || (o.asked_at && !o.asked)) return "nobody";
  return o.step === "restart" ? "itself" : "session";
}

/** Who reads the run, and what they know beyond its row. */
export type ChangeRunReader = {
  /** The viewer's user id; none on a public share, which can answer nothing. */
  id?: string | null;
  /** The viewer's name, as a deploy's hold names who sends it. */
  name?: string | null;
  /** The run's open card. */
  decision?: GateDecision | null;
  /** Who answers that card, by name or `@handle`. */
  holder?: string | null;
  /** What the session the run waits on asks. `open: false`: answered, so the session is at it again. */
  ask?: { mine: boolean; open: boolean; who?: string | null } | null;
  /** The station the graph's own stop says to resume at (lib/ship/resumeAt.ts). */
  resume?: { at: string } | null;
  /** The run's Deploy is an agent sending the change out itself. */
  deploys_itself?: boolean;
  /** Why it stopped, in words a person reads. */
  why?: string | null;
};

const STAGE_OF: Record<ShipStage, ChangeStageId> = { ci: "check", review: "check", merge: "land", deploy: "deploy", live: "deploy" };
const leafOf = (id: string) => id.split("__").pop()!;
/** A wait for the default branch to go green: the change has passed Check. */
/** Whether a run ended at its flow's "dropped" exit: whoever drove it gave the change up, which is an answer and not a failure. */
export const endedGivenUp = (run: { current_node_id?: string | null }): boolean => leafOf(run.current_node_id ?? "") === "dropped";
const waitsForMain = (id: string) => /(^|_)wait_main$/.test(leafOf(id));
/** The change's stage a station belongs to. Waiting to go live is still Deploy: Live is every target running it. */
export const changeStageOfNode = (nodeId: string | null | undefined, label?: string | null): ChangeStageId => (waitsForMain(nodeId ?? "") ? "land" : STAGE_OF[shipStageOfNode(nodeId, label)]);
const ranLast = (a: Station, b: Station) => (b.started_at ?? 0) - (a.started_at ?? 0);

/** The run's stations, latest first, without the start and the exit it ended at: an exit is only reported as reached, never entered. */
function stationsOf(run: ChangeRunRow, ended: boolean): Station[] {
  const all = [...(run.node_statuses ?? [])].reverse().sort(ranLast).filter((n) => n.node_id !== "start");
  if (!ended) return all;
  const rest = all.filter((n) => n.node_id !== run.current_node_id || n.visits !== undefined);
  return rest.length ? rest : all;
}

/** Whether a station is a Deploy of the run's own, by its id. */
const isDeploy = (id: string) => changeStageOfNode(id) === "deploy" && !/^(left|unverified|nodeploy)$/.test(leafOf(id));

/** How a person's stop is recorded (convex workflow_runs cancelRunByPerson, cancelFromCli; a dismissed card). */
const CANCELLED = /^Cancelled by user(?: \(([^)]+)\))?/;
const stoppedBy = (reason: string | null | undefined): { who: string | null } | null => {
  const m = CANCELLED.exec(reason ?? "");
  if (m) return { who: m[1] ? (/^session\b/.test(m[1]) ? "a session" : m[1]) : null };
  return /^gate dismissed$/.test(reason ?? "") || /^Stopped: Dropped at the gate/.test(reason ?? "") ? { who: null } : null;
};
/** The stops whose words say nobody knows whether the push landed (personal.cast `unknown`, `unknown_cut`). */
const LANDING_UNKNOWN = /^(?:Stopped: )?It is not known whether this run landed\b/;
const DEPLOY_FAILED = /^Stopped: The deploy that carried/;
/** A stop at a deploy that failed out there: the deploy segment's `failed`, a personal Ship's `deploy_failed`. */
const deployFailed = (run: ChangeRunRow) =>
  /^(deploy_failed|\w*deploy__failed)$/.test(run.current_node_id ?? "") || DEPLOY_FAILED.test(run.fail_reason ?? "");

/** How a run stopped, in the words codecast itself writes, for a reader who may not hear what its sessions said: the facts below read the same from it. Undefined when the reason is only theirs. */
export function stopWithoutWords(reason: string | null | undefined): string | undefined {
  const by = stoppedBy(reason);
  if (by) return `Cancelled by user${by.who ? ` (${by.who === "a session" ? "session" : by.who})` : ""}`;
  const said = LANDING_UNKNOWN.exec(reason ?? "") ?? MERGE_OFF.exec(reason ?? "") ?? DEPLOY_FAILED.exec(reason ?? "");
  return said?.[0].trim() ?? machineDeathPhrase(reason) ?? undefined;
}

/**
 * Where a run holds its change; null when it says nothing of where the change is (a run that passed without landing
 * anything, or one that landed and left the rest to deploys).
 */
export function changeRunFacts(run: ChangeRunRow | null | undefined, reader: ChangeRunReader = {}): ChangeRunFacts | null {
  if (!run) return null;
  const facts = LIVE_RUN_STATUSES.has(run.status) ? liveFacts(run, reader) : run.status === "completed" ? completedFacts(run, reader) : run.status === "failed" ? stoppedFacts(run, reader) : null;
  // Only a landing leads to Deploy, so a run that entered its own is past one.
  const past = !!landedSha(run) || (run.node_statuses ?? []).some((n) => isDeploy(n.node_id) && n.status !== "pending");
  return facts && past ? { ...facts, landed: true } : facts;
}

/** Whether what the reviewer asked for was done since: a fix finished after the last review did. */
export function fixedFindings(run: { node_statuses?: ReadonlyArray<Pick<Station, "node_id" | "status" | "completed_at">> | null }): boolean {
  const done = (run.node_statuses ?? []).filter((n) => n.status === "completed");
  const reviewed = Math.max(0, ...done.filter((n) => shipStageOfNode(n.node_id) === "review" && !isFixStation(n.node_id)).map((n) => n.completed_at ?? 0));
  return !!reviewed && done.some((n) => isFixStation(n.node_id) && (n.completed_at ?? 0) > reviewed);
}

/**
 * Whether a run got its change past Check: one of its checks or its reviewer finished, and it went on from there. One
 * that ended before that, or stopped at Check, passed nothing, even when someone landed the change by hand.
 */
export function ranPastCheck(run: ChangeRunRow, facts: ChangeRunFacts | null): boolean {
  const went = run.status === "completed" || !!landedSha(run) || (!!facts && facts.stage !== "work" && facts.stage !== "check");
  return went && stationsOf(run, !LIVE_RUN_STATUSES.has(run.status)).some((n) => n.status === "completed" && changeStageOfNode(n.node_id) === "check" && !isFixStation(n.node_id));
}

function liveFacts(run: ChangeRunRow, reader: ChangeRunReader): ChangeRunFacts {
  const at = run.current_node_id ?? null;
  const station = run.node_statuses?.find((n) => n.node_id === at);
  const since = station?.started_at ?? null;
  const live = true as const;
  if (run.status === "pending") return { state: "starting", stage: "work", live, since: run.created_at ?? null };
  const wait = run.waiting_on_session;
  if (wait) {
    const stage = changeStageOfNode(wait.node_id);
    if (!wait.blocked || reader.ask?.open === false) return { state: "fixing", stage, live, since: wait.since ?? since };
    return { state: "asks", stage, live, mine: !!reader.ask?.mine, who: reader.ask?.who ?? null, since: wait.since ?? since };
  }
  if (gateOpen(run)) {
    return { state: "gate", stage: "land", live, mine: canAnswer(reader.decision, reader.id), who: reader.holder ?? null, ...(reader.decision || reader.holder ? {} : { unheard: true }), since: run.node_statuses?.find((n) => n.node_id === run.gate_node_id)?.started_at ?? since };
  }
  if (!at || at === "start") return { state: "starting", stage: "work", live, since: since ?? run.created_at ?? null };
  const stage = changeStageOfNode(at, run.current_node_label);
  if (isFixStation(at)) return { state: "fixing", stage, live, since };
  const place = stationLeasePlace({ ...run, current_node_id: at, status: run.status }, at, station?.status);
  if (place && !place.holds) return { state: "in_line", stage: "land", live, since: place.since, place: place.position ?? null };
  if (waitsForMain(at)) return { state: "main_red", stage: "land", live, since };
  if (stage === "deploy") return { ...deployFacts(run, station, reader), live };
  if (stage === "land") {
    // This landing is on main already, and what is left of Land is its own bookkeeping.
    const past = !!landedSha(run) && (/^(landed|shipped|after_fix)$/.test(leafOf(at)) || (run.merge?.at ?? 0) >= (since ?? Infinity));
    return past ? { state: "deploy_waiting", stage: "deploy", live, since: run.merge?.at ?? since } : { state: "landing", stage, live, since };
  }
  return { state: reviewsNow(run, at, station) ? "reviewing" : "checking", stage, live, since };
}

/** Whether a reviewer is all the round still waits on: its own station, or a fan-out whose checks have all reported. */
function reviewsNow(run: ChangeRunRow, at: string, station: Station | undefined): boolean {
  if (shipStageOfNode(at, run.current_node_label) === "review") return true;
  const since = station?.started_at ?? Infinity;
  const inRound = (run.node_statuses ?? []).filter((n) => n.node_id !== at && n.node_id !== "start" && (n.status === "running" || (n.status === "completed" && (n.completed_at ?? 0) >= since)));
  const of = (stage: ShipStage) => inRound.filter((n) => shipStageOfNode(n.node_id) === stage);
  const checks = of("ci");
  return checks.length > 0 && checks.every((n) => n.status !== "running") && of("review").length > 0;
}

/** A run at Deploy: going out, held for a press, or waiting for a deploy, as its latest line says (contracts/shipRun deployHold). */
function deployFacts(run: ChangeRunRow, station: Station | undefined, reader: ChangeRunReader): Omit<ChangeRunFacts, "live"> {
  const since = station?.started_at ?? null;
  // A Deploy that is a session sends the change out itself: it says no wait's line, and it is going out while it runs.
  const itself = reader.deploys_itself ?? (!!(station?.session_id || station?.session) && station?.status === "running");
  if (itself) return { state: "deploying", stage: "deploy", since };
  const line = [...(run.node_statuses ?? [])].filter((n) => isDeploy(n.node_id) && n.result_preview).sort(ranLast)[0]?.result_preview;
  const hold = deployHold(line);
  if (hold.kind === "out") return { state: "deploying", stage: "deploy", since };
  if (hold.kind !== "press") return { state: "deploy_waiting", stage: "deploy", since };
  const mine = !!reader.id && (!hold.by || /^you$/i.test(hold.by) || hold.by === reader.name);
  return { state: "deploy_held", stage: "deploy", mine, who: mine ? null : whoWords(hold.by), since };
}

function completedFacts(run: ChangeRunRow, reader: ChangeRunReader): ChangeRunFacts | null {
  const live = false as const;
  const since = run.updated_at ?? null;
  if (handedUnmerged(run)) return { state: "handed", stage: "land", live, who: roleOf(run), since };
  const stations = stationsOf(run, true);
  const end = leafOf(run.current_node_id ?? "");
  if (stations.some((n) => isDeploy(n.node_id) && n.status === "completed")) {
    if (/^(exit|live)$/.test(end)) return { state: "live", stage: "live", live, since };
    // The step it left for a person (personal.cast `left`). With nothing sent, the change goes no further without them.
    const left = stations.find((n) => leafOf(n.node_id) === "left" && n.status === "completed");
    const step = left ? left.result_preview?.trim() || "One step left for a person" : null;
    if (end === "nodeploy") return step ? { state: "deploy_held", stage: "deploy", live, mine: false, who: null, since, why: step } : { state: "nothing_deploys", stage: "deploy", live, since };
    return { state: "deployed_unseen", stage: "deploy", live, since, why: reader.why ?? step };
  }
  // It went through a landing and passed, and no landing is on it: nobody can say it is on main.
  if (!landedSha(run) && stations.some((n) => changeStageOfNode(n.node_id) === "land" && !isFixStation(n.node_id))) return { state: "landing_unknown", stage: "land", live, since };
  return null;
}

/** The role a run left its merge to, from its Merge station's words or the refusal it stopped on. */
function roleOf(run: ChangeRunRow): string | null {
  const said = [run.fail_reason, ...(run.node_statuses ?? []).map((n) => n.result_preview)];
  for (const text of said) { const role = handedRole(text) ?? mergeOffRole(text); if (role) return role; }
  return null;
}

function stoppedFacts(run: ChangeRunRow, reader: ChangeRunReader): ChangeRunFacts {
  const live = false as const;
  const since = run.updated_at ?? null;
  const last = stationsOf(run, true)[0]?.node_id ?? null;
  const stage: ChangeStageId = last && last !== "start" ? changeStageOfNode(last) : "work";
  const by = owedBy(run);
  const owed = by && by !== "nobody" ? { owed: { by, why: run.owed!.why } } : {};
  const base = { stage, live, since, ...(reader.why ? { why: reader.why } : {}) };
  const person = stoppedBy(run.fail_reason);
  if (person) return { ...base, state: "cancelled", who: person.who };
  if (endedGivenUp(run)) return { ...base, state: "cancelled", gave_up: true };
  if (LANDING_UNKNOWN.test(run.fail_reason ?? "")) return { ...base, state: "landing_unknown", stage: "land" };
  if (mergeOffIn(run.fail_reason) && !landedSha(run)) return { ...base, state: "handed", stage: "land", who: roleOf(run) };
  const death = machineDeathOf(run.fail_reason);
  const resume_at = reader.resume?.at ?? run.stop_station ?? null;
  if (death) return { ...base, ...owed, state: "machine_died", resume_at: death.kind === "checkout_gone" ? null : resume_at ?? run.machine_tries?.station ?? null, why: reader.why ?? `It ended with ${machineDeathWords[death.kind]}` };
  if (deployFailed(run)) return { ...base, state: "deploy_failed", stage: "deploy" };
  return { ...base, ...owed, state: "stopped", resume_at };
}
