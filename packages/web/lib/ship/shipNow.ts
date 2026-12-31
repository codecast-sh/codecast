// The word and tone of a session's change wherever a chip says them outside the change's own page: the inbox card, the
// session header, the phone's list (docs/architecture/changes.md CH2, CH13). They are the shared lifecycle's, read from
// rows the inbox feeds already hold (the record, its runs, its landing's reach), so a card and the change it opens say
// one thing in one color. sessionShip's own words stay for a run with no change record. Pure; relative imports only: the
// phone reads it too.
import { LIVE_RUN_STATUSES } from "@codecast/shared/contracts/shipRun";
import { isPrivateLink, type CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import type { ChangeRunReader, ChangeRunRow, ChangeTone } from "@codecast/shared/changeLifecycle";
import type { DeployReach } from "@codecast/shared/contracts/deployReach";
import { codeChangeLifecycle, codeChangeOpen, settledCodeChange, type CodeChangeDetailRow, type CodeChangeView } from "../changes/record";
import type { GateDecision } from "./journey";
import { landedSha } from "./runRecord";
import { runAskOf, type AskRow } from "./sessionAsk";
import type { SessionShip } from "./sessionShip";

export type ShipNow = { word: string; tone: ChangeTone };

type Run = ChangeRunRow & { _id: string; change_id?: string | null; change_short_id?: string | null; change_title?: string | null; spawner_conversation_id?: string | null; workspace?: string | null };
export type ShipNowRows = {
  workflowRuns?: Record<string, any>;
  deployReach?: Record<string, Pick<DeployReach, "state" | "targets">>;
  sessionDecisions?: Record<string, any>;
  codeChanges?: Record<string, CodeChangeRow>;
  codeChangeDetails?: Record<string, CodeChangeDetailRow>;
};

/** A run's change before its record is held: what the run itself says of it. */
function recordOfRun(run: Run): CodeChangeRow {
  const sha = landedSha(run);
  const at = run.created_at ?? 0;
  return {
    _id: run.change_id ?? run._id, short_id: run.change_short_id!, user_id: "", workspace: run.workspace ?? "", title: run.change_title ?? run.change_short_id!, title_source: "files", source: "session",
    started_at: at, created_at: at, updated_at: run.updated_at ?? at, ...(sha ? { landed_sha: sha, landed_at: run.updated_at ?? at } : {}),
  };
}

const changeKey = (r: Run) => r.change_short_id ?? null;

/** Where a change is from what the lists feed: every run held of it, its record, and how far its landing went. */
function nowOf(change: CodeChangeView, runs: ReadonlyArray<Run>, rows: ShipNowRows, viewer: string | null): ShipNow | null {
  const reach = change.landed_sha ? rows.deployReach?.[change.landed_sha] : undefined;
  const live = runs.find((r) => LIVE_RUN_STATUSES.has(r.status));
  const decisions = rows.sessionDecisions ?? {};
  const reader: ChangeRunReader = {
    id: viewer,
    decision: live?.gate_decision_id ? ((decisions[live.gate_decision_id] as GateDecision | undefined) ?? null) : null,
    ask: live ? runAskOf(live as any, decisions as Record<string, AskRow>, viewer) : null,
  };
  const view: CodeChangeView = { ...settledCodeChange(change), ...(reach ? { reach: reach as DeployReach, reach_read: "read" as const } : {}) };
  const now = codeChangeLifecycle(view, reader, { runs })?.now;
  return now ? { word: now.word, tone: now.tone } : null;
}

/** Each session a change in a live run was partly written by, from the changes whose writers the store holds. */
function writtenElsewhere(rows: ShipNowRows, live: ReadonlyMap<string, Run>): Array<{ session: string; change: string }> {
  const out: Array<{ session: string; change: string }> = [];
  for (const run of live.values()) {
    const detail = run.change_id ? rows.codeChangeDetails?.[run.change_id] : undefined;
    if (!detail) continue;
    for (const w of [detail.writer, ...(detail.writers ?? [])]) if (w && !isPrivateLink(w)) out.push({ session: w.conversation_id, change: run.change_short_id! });
  }
  return out;
}

/**
 * The sessions' ship states with each change's own now laid on. A session none of whose own runs is on its way takes the
 * change another session is shipping with its edits in it.
 */
export function withShipNows(ships: ReadonlyMap<string, SessionShip>, rows: ShipNowRows, viewer: string | null): Map<string, SessionShip> {
  const out = new Map(ships);
  const byChange = new Map<string, Run[]>();
  const live = new Map<string, Run>();
  const going = new Set<string>();
  for (const r of Object.values(rows.workflowRuns ?? {}) as Run[]) {
    const key = changeKey(r);
    if (!key) continue;
    const list = byChange.get(key);
    if (list) list.push(r); else byChange.set(key, [r]);
    if (!LIVE_RUN_STATUSES.has(r.status)) continue;
    live.set(key, r);
    if (r.spawner_conversation_id) going.add(String(r.spawner_conversation_id));
  }
  if (!byChange.size) return out;
  const nows = new Map<string, ShipNow | null>();
  const nowFor = (change: string): ShipNow | null => {
    if (!nows.has(change)) {
      const runs = byChange.get(change) ?? [];
      const id = runs[0]?.change_id;
      const record = (id ? rows.codeChanges?.[id] : undefined) ?? (runs[0] ? recordOfRun(runs.find((r) => landedSha(r)) ?? runs[0]) : null);
      nows.set(change, record ? nowOf(record, runs, rows, viewer) : null);
    }
    return nows.get(change)!;
  };
  for (const [session, ship] of ships) {
    const now = ship.change ? nowFor(ship.change) : null;
    if (now) out.set(session, { ...ship, now });
  }
  for (const { session, change } of writtenElsewhere(rows, live)) {
    const run = live.get(change)!;
    const record = run.change_id ? rows.codeChanges?.[run.change_id] : undefined;
    if (going.has(session) || (record && !codeChangeOpen(record))) continue;
    const now = nowFor(change);
    if (now) out.set(session, { words: now.word, tone: "wait", change, now });
  }
  return out;
}
