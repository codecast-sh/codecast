// One change on its way as both Deploys views say it (deploys.md DP22, DP23): its title and page, its steps as drawn,
// and the session it is with. Pure: no store, no React.
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import { entityRoute } from "@codecast/shared/entities";
import type { SessionAsk } from "../ship/sessionAsk";
import { runWordTarget, stepper, type StepState } from "./board";
import { wayWords, type OnItsWay } from "./commits";
import { drivenSteps, pulseOf, sessionNow, type ChangeStatus } from "./status";

export const runTitle = (r: ShippingRun): string | null => r.change_title ?? r.task_title ?? r.change_short_id ?? r.task_short_id ?? null;
export const runHref = (r: ShippingRun): string => (r.change_short_id && entityRoute("change", r.change_short_id)) || (r.task_short_id ? `/tasks/${r.task_short_id}` : `/workflows/runs/${r._id}`);

/** A change's steps as drawn; one held on purpose waits, it did not fail. */
export const marksOf = (r: ShippingRun, status: ChangeStatus): StepState[] =>
  drivenSteps(r, status) ?? (status.kind === "held" ? stepper(r).map((s) => (s === "failed" || s === "active" ? "waiting" : s)) : stepper(r));

/** The session a change is with, what it last did, and where the change's words lead. */
export function runNow(x: OnItsWay, o: { ask: SessionAsk | null; pulse: ShipPulse | null; now: number }) {
  const { run: r, status } = x;
  const life = pulseOf(o.pulse, r._id, o.now);
  const session = sessionNow(r, life, o.now);
  return { ...wayWords(r, status), to: runWordTarget(r, o.ask), life, session, with_: session?.id ?? (r.stand_in ? null : r.spawner_conversation_id) };
}
