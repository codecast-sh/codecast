// A landing that is history (docs/architecture/changes.md CH13): the change went out long enough ago that how its own
// deploy ended is nobody's turn any more, since every deploy after it carried it too. The settled fact is that it is on
// main. What its CI and its deploys did stays on its stages' lines, for whoever
// looks; none of them reads as a pass. Pure, with relative imports only.
import { lifecycleSettled, type Lifecycle } from "./lifecycle";

/** A landed change's lifecycle as a list of what shipped reads it: live, landed and reverted as they are, any other as on main. */
export function landingAsHistory(l: Lifecycle): Lifecycle {
  if (lifecycleSettled(l) || l.now.state === "unknown") return l;
  return {
    ...l,
    stages: l.stages.map((s) => (s.id === "deploy" || s.id === l.now.stage ? { ...s, state: "unknown" as const } : s)),
    now: { stage: "deploy", state: "unknown", word: "on main", detail: null, tone: "muted", since: null },
  };
}
