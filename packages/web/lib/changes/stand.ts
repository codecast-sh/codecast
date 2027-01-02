// Where a change stands, read once for every surface that lists changes (docs/architecture/changes.md CH13): its
// lifecycle, corrected by the signs of life its run shows (lib/deploys/status), its turn to land, and how long until it is
// live. The list, the Track and the counts all read this, so none of them can tell a change apart from another. Pure.
import { withSign, type Lifecycle, type LifeSign } from "@codecast/shared/changeLifecycle";
import type { RepoChange } from "../../hooks/useChangesOf";
import type { OnItsWay } from "../deploys/commits";
import { lifecycleSpeaks } from "../deploys/cardNow";
import type { ChangeKind, ChangeStatus } from "../deploys/status";
import type { Span } from "../deploys/forecast";
import { landedAt } from "./landed";

/** Whom a change that waits on a person waits on. */
export type Asked = {
  /** The decision it waits for, by its short id, where there is one. */
  decision: string | null;
  who: string | null;
  /** The reader may answer it. */
  mine: boolean;
  /** Answered here already: nobody is waited on, whatever the run's last reading says. */
  over?: boolean;
};

/** What its run adds to a change on its way. */
export type Stand = {
  /** What its run is at. It decides the group, whether or not the lifecycle's own word already says it. */
  kind: ChangeKind;
  /** Why it waits and what happens next, in the recorded words. */
  why: string | null;
  next: string;
  /** The decision it waits for, while one is open. */
  decision?: string;
  /** What its signs of life say that its facts do not. */
  sign: LifeSign | null;
  /** Its turn in the merge line, as the queue says it. */
  place: number | null;
  /** How long until it is live, when enough like it went before. */
  live: Span | null;
};

/** The sign a status reads as, where it knows better than the facts; null where the lifecycle's own word holds. */
function signOf(status: ChangeStatus, l: Lifecycle): LifeSign | null {
  const { now } = l;
  if (status.kind === "line") return status.state.tone === "yellow" ? "landing" : "in_line";
  if (lifecycleSpeaks(status, l)) return null;
  // A failure or a person's turn that the facts record stands, unless what was stopped was parked on purpose.
  if (now.tone === "blue" || (now.tone === "red" && status.kind !== "held")) return null;
  switch (status.kind) {
    case "stalled": return "stalled";
    case "limit": return "limited";
    case "held": return "held";
    case "person": return "asked";
    case "unknown": return "silent";
    default: return null;
  }
}

/** A change with what its run's status says of it. One already on main or closed is past what a run can say. */
export function withStand(c: RepoChange, way: (Pick<OnItsWay, "status" | "live"> & { asked?: Asked | null }) | undefined): RepoChange {
  if (!way || landedAt(c) !== null || c.facts.closed) return c;
  const { asked } = way;
  const status: ChangeStatus = way.status.kind === "person" && asked?.over ? { ...way.status, kind: "reading" } : way.status;
  const decision = status.kind === "person" ? asked?.decision : null;
  const sign = signOf(status, c.lifecycle);
  return {
    ...c,
    lifecycle: sign ? withSign(c.lifecycle, sign, { since: status.since, place: status.place, who: asked?.who, mine: asked?.mine }) : c.lifecycle,
    stand: { kind: status.kind, why: status.why, next: status.next, ...(decision ? { decision } : {}), sign, place: status.place ?? null, live: way.live },
  };
}

export type ChangePlace = "work" | "check" | "land" | "deploy";

/** The stretch of the way to live a change is on: what has reached main goes live, whatever its checks there say. */
export const placeOfChange = (c: RepoChange): ChangePlace => {
  const { stage } = c.lifecycle.now;
  return landedAt(c) !== null || stage === "live" ? "deploy" : stage;
};

/** Its turn among those landing, the one landing now first; null for one with no turn read. */
export function landTurn(c: RepoChange): number | null {
  const { now } = c.lifecycle;
  if (now.stage !== "land" || landedAt(c) !== null) return null;
  if (now.state !== "active" && now.state !== "waiting") return null;
  return c.stand?.place ?? c.facts.run?.place ?? (c.ship?.lease_place?.holds ? 1 : null);
}

/** The deploy targets a landed change goes to and has not reached, and those it runs on. Null until its reach is read. */
export function targetsOf(c: RepoChange): { owed: string[]; live: string[] } | null {
  const reach = c.facts.reach?.targets;
  if (!reach?.length) return null;
  const on = (live: boolean) => reach.filter((t) => (t.state === "live") === live).map((t) => t.target);
  return { owed: on(false), live: on(true) };
}
