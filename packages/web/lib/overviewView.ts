// What the session overview draws, as one pure decision. The words come from
// the written overview; the state, who asked, what a person has said since and
// what waits on them come from live records, so a line the model wrote earlier
// never stands in for what is true now.
import type { WorkState } from "@codecast/shared/contracts";
import { isProgramSent } from "@codecast/shared/contracts/automaticWake";
import { isTypedWords } from "@codecast/shared/contracts/staleCards";
import type { SessionStatus } from "./sessionStatus";

type MessageRef = { message_id: string; at: number };
/** One sentence and the message it rests on. */
export type NarrativeLine = MessageRef & { text: string };
export type NarrativeStep = {
  ask: string;
  asked: MessageRef & { from: "person" | "session" | "trigger" | "agent" | "summary"; by?: string };
  /** What happened, sentence by sentence. An overview from before Dec 28, 2026 has only `outcome`. */
  story?: NarrativeLine[];
  outcome: string;
  shown: MessageRef;
  end: "done" | "open" | "replaced";
  image?: string;
  /** The picture's own message, when it is not `shown`. */
  pictured?: MessageRef;
};
export type NarrativeRow = {
  status: "pending" | "ready" | "failed";
  narrative?: { goal: string; steps: NarrativeStep[]; left?: NarrativeLine[]; headline: string; detail: string; needs: string; now: MessageRef };
  covered_at?: number;
  written_at?: number;
  /** A very long session is read from its opening and its newest stretch; this is what lies between. */
  skipped?: { from: number; to: number };
  error_code?: string;
};
/** Something a person wrote after the overview was. */
export type NewAsk = { id: string; at: number; text: string };

const STATUS_OF: Record<WorkState, SessionStatus> = { needs_input: "needs_you", working: "working", dormant: "dormant", done: "done", idle: "idle" };

/** Whether the server has said if an overview is written: not yet, it cannot be reached, or yes. */
export type OverviewAnswer = "asking" | "silent" | "given";

export type OverviewView = {
  /** "asking": the server has not said yet whether one is written. "writing": a first overview is on its way. "none": it could not be written. "unknown": the server cannot be asked, so only what the window knows is shown. */
  body: "ready" | "asking" | "unknown" | "writing" | "none";
  status: SessionStatus | null;
  headline: string;
  detail: string;
  /** What only a person can give, when no live question already asks for it. */
  needs: string;
  now?: MessageRef;
  /** What the session is about. */
  about: string;
  steps: Array<NarrativeStep & { story: NarrativeLine[] }>;
  /** What is still to come. */
  left: NarrativeLine[];
  /** Messages the overview was written without, and how many steps come before them. */
  gap?: { from: number; to: number; before: number };
  newAsks: NewAsk[];
};

export function overviewView(input: { row: NarrativeRow | null | undefined; workState: WorkState | null; newAsks: NewAsk[]; waiting: number; answer?: OverviewAnswer }): OverviewView {
  const n = input.row?.narrative;
  const status = input.workState ? STATUS_OF[input.workState] : null;
  if (!n) return { body: input.answer === "asking" ? "asking" : input.answer === "silent" ? "unknown" : input.row?.status === "failed" ? "none" : "writing", status, headline: "", detail: "", needs: "", about: "", steps: [], left: [], newAsks: [] };
  const skipped = input.row?.skipped;
  // A message since may have answered it, and a live question says it better.
  const needs = input.newAsks.length || input.waiting ? "" : n.needs;
  return { body: "ready", status, headline: n.headline, detail: n.detail, needs, now: n.now, about: n.goal, steps: n.steps.map((s) => ({ ...s, story: s.story ?? (s.outcome ? [{ ...s.shown, text: s.outcome }] : []) })), left: n.left ?? [], gap: skipped && { ...skipped, before: n.steps.filter((s) => s.asked.at <= skipped.from).length }, newAsks: input.newAsks };
}

type Row = { _id: string; role: string; content?: string | null; timestamp: number; tool_results?: unknown[] | null; queued?: string; client_id?: string };
const NEW_ASKS = 20;

/** What people typed after `after`, oldest first, from the messages the window holds. Walks from the newest, so a long transcript costs only its news. */
export function newAsksSince(messages: readonly Row[] | undefined, after: number | undefined): NewAsk[] {
  if (!messages?.length || after === undefined) return [];
  const out: NewAsk[] = [];
  for (let i = messages.length - 1; i >= 0 && messages[i].timestamp > after && out.length < NEW_ASKS; i--) {
    const m = messages[i];
    if (m.role !== "user" || m.tool_results?.length || isProgramSent(m) || !isTypedWords(m.content ?? "")) continue;
    out.push({ id: m._id, at: m.timestamp, text: m.content!.trim() });
  }
  return out.reverse();
}

/** When a step was asked: the clock today, the day before that, so a long story reads by its days. */
export function stepTime(at: number, locale: string | undefined, now: number): string {
  const today = new Date(now).toDateString() === new Date(at).toDateString();
  return new Intl.DateTimeFormat(locale, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" }).format(at);
}

/** Who a step came from, when it was not the reader: a name, or what kind of sender it was. */
export function askerLabel(asked: NarrativeStep["asked"], who: { meId?: string; ownerId?: string; nameOf: (id: string) => string | undefined }): { name: string } | { kind: "session" | "trigger" | "agent" | "someone" } | null {
  if (asked.from === "session" || asked.from === "trigger") return { kind: asked.from };
  if (asked.from !== "person") return { kind: "agent" };
  const id = asked.by ?? who.ownerId;
  if (id && id === who.meId) return null;
  const name = id && who.nameOf(id);
  // No label reads as "you asked this", so a person who cannot be named still gets one.
  return name ? { name } : { kind: "someone" };
}
