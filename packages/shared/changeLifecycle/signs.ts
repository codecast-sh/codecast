// What signs of life say of a change a run is taking to main (docs/architecture/changes.md CH5). Its facts say how far it
// has got. Whether anything still moves it is read apart, minute by minute: its session, its machine, its account and the
// merge queue (deploys.md DP21). A sign that knows better than the facts gives the now its word here, so every surface
// that reads signs says the same one. Pure.
import { ordinal } from "../contracts/workQueue";
import type { ChangeTone, Lifecycle, LifecycleNow, StageState } from "./lifecycle";

export type LifeSign =
  /** What it waited for is gone or overdue, and nothing will wake it. */
  | "stalled"
  /** Its session is out of account usage. */
  | "limited"
  /** It waits for something on purpose. */
  | "held"
  /** Its session waits on a person. */
  | "asked"
  /** The queue has it in CI, or main is about to take it. */
  | "landing"
  /** It waits its turn to land. */
  | "in_line"
  /** Nothing says either way whether it moves. */
  | "silent";

const SAYS: Record<Exclude<LifeSign, "silent" | "asked">, { stage?: "land"; state: StageState; word: string; tone: ChangeTone }> = {
  stalled: { state: "waiting", word: "stalled", tone: "orange" },
  limited: { state: "waiting", word: "account limit", tone: "orange" },
  held: { state: "waiting", word: "on hold", tone: "muted" },
  landing: { stage: "land", state: "active", word: "landing", tone: "yellow" },
  in_line: { stage: "land", state: "waiting", word: "in line", tone: "muted" },
};

/** A question, in the words its facts would give it: the reader's own, or the name of whoever it waits on. */
const asks = (who: string | null | undefined, mine: boolean | undefined): (typeof SAYS)["held"] =>
  mine ? { state: "you", word: "asks you", tone: "blue" } : { state: "waiting", word: `asks ${who ?? "a person"}`, tone: "muted" };

/** The lifecycle with what the sign says as its now. `who` and `mine`: whom an `asked` one waits on. */
export function withSign(l: Lifecycle, sign: LifeSign, o: { since?: number | null; place?: number | null; who?: string | null; mine?: boolean } = {}): Lifecycle {
  if (sign === "silent") return l.now.tone === "muted" ? l : { ...l, now: { ...l.now, tone: "muted" } };
  const { stage = l.now.stage, state, word, tone } = sign === "asked" ? asks(o.who, o.mine) : SAYS[sign];
  const now: LifecycleNow = { stage, state, word, tone, detail: sign === "in_line" && o.place ? ordinal(o.place) : null, since: o.since ?? l.now.since };
  const order = l.stages.findIndex((s) => s.id === stage);
  return {
    ...l,
    now,
    stages: l.stages.map((s, i) => (s.id === stage ? { ...s, state } : i < order && (s.state === "active" || s.state === "waiting") ? { ...s, state: "done" } : s)),
  };
}
