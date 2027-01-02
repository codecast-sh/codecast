// A gate whose asking station posted its own decision (workflow `asker=`):
// that decision's options, in the order the session wrote them, matched onto
// the gate's edges, so an answer by option index routes the run. An option
// takes the edge the presenter posted it with (`cast decide --option-route`);
// one posted without names its edge by label, or leads with it ("Revise:
// tighten the close note"), else by verdict; one that names no edge carries
// no key, and its label routes as text.
import { taggedVerdict, verdictOfOption } from "@codecast/shared/contracts/changeCard";
import { rowsOfWork } from "./changeKey";
import { isPriorityCard } from "./priorityCardAccess";
import { shippedByOutsider } from "./decisionAccess";
import type { Doc } from "../_generated/dataModel";
import { OWN_WORDS_LEAD, gateEdgeChoices, matchGateChoice, namesGateKey } from "@codecast/shared/contracts/gateReply";
import { pinnedVersionOf } from "./runGraph";

export type GateChoice = { key: string; label: string; description?: string; target: string };

const bare = (s: string) => s.replace(/^\s*\[?[A-Za-z0-9]{1,3}\]\s*/, "").trim().toLowerCase();

// Each edge is taken by one option, except in a run's gate mirror (`shareVerdicts`), where every option naming a verdict, or posted with a route, takes that
// verdict's edge: a card may offer three ways to revise (sd-7221), and each is a Revise.
export function alignGateChoices(options: ReadonlyArray<{ label: string; route?: string }>, choices: ReadonlyArray<GateChoice>, opts: { shareVerdicts?: boolean } = {}): Array<GateChoice | null> {
  const taken = new Set<string>();
  const pick = (test: (c: GateChoice) => boolean, shared = false) => {
    const c = choices.find((x) => (shared || !taken.has(x.key)) && test(x));
    if (c) taken.add(c.key);
    return c ?? null;
  };
  return options.map((o) => {
    // A route the presenter gave the option (--option-route) is the edge it takes, whatever its words say; one the gate
    // has no edge for takes none.
    const route = o.route?.trim().toLowerCase();
    if (route && opts.shareVerdicts) return pick((c) => c.key.toLowerCase() === route || verdictOfOption(c.label) === route || bare(c.label) === route, true);
    const label = bare(o.label);
    const verdict = verdictOfOption(o.label);
    const leads = (c: GateChoice) => { const g = bare(c.label); return label === g || label.startsWith(`${g} `) || label.startsWith(`${g}:`); };
    const byVerdict = () => (verdict ? pick((c) => verdictOfOption(c.label) === verdict, opts.shareVerdicts) : null);
    // An option tagged with its verdict takes that edge whatever its words lead with ("Drop the floor (Revise)").
    return pick((c) => bare(c.label) === label) ?? (taggedVerdict(o.label) ? byVerdict() : pick(leads) ?? byVerdict());
  });
}

// The run's gate mirror for a decision's options (gate_choices): entry i is
// the edge option i names, or a keyless entry in that option's words. Every
// reader maps an answer's option index through it, so it is rebuilt from the
// options' words whenever they change (followOptions), never kept by position.
export function gateMirror(options: ReadonlyArray<{ label: string; route?: string }>, choices: ReadonlyArray<GateChoice>): GateChoice[] {
  return alignGateChoices(options, choices.filter((c) => c.key), { shareVerdicts: true }).map((c, i) => (c ? { key: c.key, label: c.label, target: c.target } : { key: "", label: options[i].label, target: "" }));
}

// Every choice a run's open gate offers, read from the graph the run pinned, or null with none pinned. The mirror keeps
// only the edges the card's options took, so a card whose options named no edge (sd-7182's "Land it") realigns against
// these when its presenter routes them, never against what the first alignment left.
export async function pinnedGateChoices(ctx: { db: any }, run: Pick<Doc<"workflow_runs">, "gate_node_id" | "graph_version_id" | "flow_versions">): Promise<GateChoice[] | null> {
  if (!run.gate_node_id) return null;
  const pinned = await pinnedVersionOf(ctx, run);
  const choices = pinned ? gateEdgeChoices((pinned.graph as { edges?: Array<{ from: string; to: string; label?: string }> }).edges ?? [], run.gate_node_id) : [];
  return choices.length ? choices : null;
}

// Where each of a decision's old options sits among its new ones, matched by
// its words (then its verdict), or undefined when no new option says it. A
// re-ask may reorder its options (sd-2373 moved Ship from 1 to 2), so anything
// that names an option by index follows it through this.
export function optionMoves(before: ReadonlyArray<{ label: string }>, after: ReadonlyArray<{ label: string }>): Array<number | undefined> {
  const newToOld = alignGateChoices(after, before.map((o, i) => ({ key: String(i), label: o.label, target: "" })));
  return before.map((_, i) => { const at = newToOld.findIndex((c) => c?.key === String(i)); return at < 0 ? undefined : at; });
}

// The card a gate decides on is the one its presenting station posted; the
// gate asks no question of its own. That card stands while it waits on a
// person, and once a person answered it after the station last started
// presenting: answered before the run reached its gate (sd-1600, answered 26 s
// after it was posted and 3 s before its gate paused), or on an earlier pass
// of a run resumed at its gate. An answer from before the station's latest
// visit was to a card the station has replaced since.
export async function standingCard(
  ctx: { db: any },
  run: { _id: string; node_statuses?: Array<{ node_id?: string; session_id?: string; started_at?: number; outcome?: string }> },
  stationId: string,
  nodeId: string,
  askerRef: { node?: string; session?: string } | undefined,
) {
  // The asker's visit is its station's row, found by node id: the runner names its session by full conversation id
  // while the row keeps the short id it reported, and short ids are shared prefixes (ct-86756). With no station named,
  // only an exact session id finds it.
  const asker = askerRef?.session ? run.node_statuses?.find((n) => (askerRef.node ? n.node_id === askerRef.node : n.session_id === askerRef.session)) : undefined;
  const presentedAt = asker?.started_at ?? Infinity;
  // A presenting visit a resume abandoned (resumeRunAt clears a running station's start) presented nothing, so an answer
  // the run never took an edge on still stands (ct-113062 resumed at Decide reads Ashot's Ship on sd-7221). One it routed
  // is spent: stamped since gate_routed_at exists, and before that, the gate's last outcome was an edge's key.
  const gateOutcome = run.node_statuses?.find((n) => n.node_id === nodeId)?.outcome;
  const unrouted = (d: any) => !!asker && asker.started_at === undefined && !d.gate_routed_at && (!gateOutcome || gateOutcome === "success" || gateOutcome === "failure");
  const ofStation = (status: string) => ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", stationId).eq("status", status)).collect();
  // A card still with its readers stands: the run stays paused on it until it passes and is answered.
  const [pending, checking, answered] = await Promise.all([ofStation("pending"), ofStation("checking"), ofStation("answered")]);
  // A priority card sitting in the station's session is no card of its gate (lib/priorityCardAccess).
  const forThisGate = (d: any) => !isPriorityCard(d) && (!d.workflow_run_id || (String(d.workflow_run_id) === String(run._id) && d.gate_node_id === nodeId));
  const stands = (d: any) => d.status === "pending" || d.status === "checking" || ((d.resolved_at ?? 0) >= presentedAt || unrouted(d)) && (d.answer_index !== undefined || !!d.answer_text?.trim());
  return [...pending, ...checking, ...answered].filter((d: any) => forThisGate(d) && stands(d)).sort((a: any, b: any) => b.created_at - a.created_at)[0] ?? null;
}

// What an answer hands the runner as gate_response (the-line.md L4): the
// chosen option's key; a note typed beside it after the key, so the runner
// routes on the key and hands the note to the next node; the note or the
// option's label when the option names no edge. Words with no option picked,
// or beside an option that names no edge, route as written when they name a key outright ("R: note", the
// dispatcher's gather; namesGateKey). Any other words (the card's open
// answer) go behind OWN_WORDS_LEAD: the runner also reads "K words" as option K,
// and "A few concerns" must never approve. Led this way they name no key, so the
// runner hands them to the presenting station as a question back
// (runner.ts executeRemoteHumanGate, which takes the lead off), on every CLI version.
// An answer with no words (a form, multi or rank card's answer_json) still
// hands over its label, so the run resumes on it.
export function gateResponseOf(key: string | undefined, note: string | undefined, label: string | undefined, picked: boolean): string {
  const text = note?.trim();
  // A picked option that names no edge (gateMirror's key "") is not one the runner can route, so its note reads as
  // unpicked words do.
  if ((!picked || !key) && text) return namesGateKey(text) ? text : `${OWN_WORDS_LEAD}${text}`;
  if (!key) return label || "";
  if (!text) return key;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\[?${escaped}\\]?([:\\s]|$)`, "i").test(text) ? text : `${key}: ${text}`;
}

/** What an answer hands a run, and every edge the runner may match it to: its graph's, and those the card's options took. */
export function gateAnswerOf(answer: { answer_index?: number; answer_text?: string }, label: string | undefined, mirror: ReadonlyArray<GateChoice>, edges: ReadonlyArray<GateChoice>): { response: string; edges: GateChoice[] } {
  const picked = answer.answer_index !== undefined;
  const key = picked ? mirror[answer.answer_index!]?.key : undefined;
  const all = [...edges, ...mirror].filter((c) => c.key);
  const said = gateResponseOf(key, answer.answer_text, label, picked);
  // A label that names no edge never routes by the letter it opens with. "[S] go" on a picked option names its edge.
  const named = picked && /^\[.\]/.test(said) && mirror[answer.answer_index!]?.label === said;
  const response = !key && !named && !answer.answer_text?.trim() && matchGateChoice(said, all) ? `${OWN_WORDS_LEAD}${said}` : said;
  return { response, edges: all };
}

/**
 * What a resume at `node` does to the run's gate binding: keep it, bind the answer back, or clear it (null).
 *
 * The run went on from its gate on an answered card and is resumed at a station other than that gate. The card is
 * spent for the gate (gate_routed_at), so the binding is the only record of whose answer the run went on from, and a
 * station past the gate reads it (Union's Person approved, landApprover). So it is kept, and a binding an earlier
 * resume cleared is bound back to the run's newest card for that gate when that card is answered and routed. A newer
 * card still open for the gate, a run paused at its gate, or a resume at the gate itself asks again as before. So does
 * a Ship from someone outside the card's owners: it was never the gate's answer (shippedByOutsider).
 * ct-114957: card-approves failed on a host with no model key, a resume at Person approved cleared the binding, and
 * Ashot's Ship on sd-7492 could never be read again.
 */
export async function gateKeptOn(ctx: { db: any }, run: Doc<"workflow_runs">, node: string): Promise<Partial<Doc<"workflow_runs">> | null> {
  const gate = run.gate_node_id;
  if (run.status === "paused" || !gate || node === gate) return null;
  if (!(run.node_statuses ?? []).some((n) => n.node_id === gate && n.status === "completed")) return null;
  const outside = (card: any, mirror: GateChoice[]) => shippedByOutsider(card, gateAnswerOf(card, card.options[card.answer_index ?? -1]?.label, mirror, run.gate_choices ?? []));
  if (run.gate_decision_id) {
    const bound: any = await ctx.db.get(run.gate_decision_id);
    return bound?.status === "answered" && !outside(bound, run.gate_choices ?? []) ? {} : null;
  }
  if (!run.gate_choices?.length) return null;
  const cards = (await rowsOfWork<Doc<"session_decisions">>(run, {
    change: (id) => ctx.db.query("session_decisions").withIndex("by_change", (q: any) => q.eq("change_id", id)).collect(),
    task: (id) => ctx.db.query("session_decisions").withIndex("by_task", (q: any) => q.eq("task_id", id)).collect(),
  }))
    .filter((d: any) => String(d.workflow_run_id ?? "") === String(run._id) && d.gate_node_id === gate && d.status !== "withdrawn" && d.status !== "dismissed" && d.status !== "suggested");
  const card = cards.sort((a: any, b: any) => b.created_at - a.created_at)[0];
  if (!card || card.status !== "answered" || !card.gate_routed_at) return null;
  const choices = gateMirror(card.options, run.gate_choices);
  if (outside(card, choices)) return null;
  const i = card.answer_index ?? -1;
  return { gate_decision_id: card._id, gate_choices: choices, gate_response: gateAnswerOf(card, card.options[i]?.label, choices, run.gate_choices).response };
}

// "[A] Approve" → "Approve": the decision numbers its options itself; the
// gate key lives on the run's gate_choices mirror and maps back by index.
export function stripGateKey(label: string): string {
  return label.replace(/^\[[^\]]*\]\s*/, "").trim() || label;
}

// The option a gate key in the run panel's text names. answerGateCore asks it
// only of text that names a key outright (namesGateKey).
export function gateChoiceIndex(choices: Array<{ key: string }> | undefined, response: string): number {
  const hit = matchGateChoice(response, choices ?? []);
  return hit ? (choices ?? []).indexOf(hit) : -1;
}
