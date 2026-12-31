// How an answer reached its card, beside whose name it is in: `via` the
// session that carried it, `agent_tab` the kind of tab, when the app reported
// one. No route on a row means it is not known.

import { restatedAnswerDetail } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";

export type AnswerRoute = { via?: Id<"conversations">; agent_tab?: boolean };

/** Whether an answer has a route: a card that takes only its person's own answer refuses it. */
export function carriedByAgent(by: { via?: unknown; agent_tab?: boolean } | null | undefined): boolean {
  return !!by && (!!by.via || by.agent_tab === true);
}

/** The answered_by a row keeps: who, and the route. */
export function answeredByStamp<K extends string>(by: { kind: K; id: string; signed_in?: boolean; texted?: boolean } & AnswerRoute): { kind: K; id: string; by_token?: boolean } & AnswerRoute {
  return { kind: by.kind, id: by.id, ...(by.kind === "user" && !by.via && !by.signed_in && !by.texted ? { by_token: true } : {}), ...(by.via ? { via: by.via } : {}), ...(by.agent_tab ? { agent_tab: true } : {}) };
}

/** The route the app sends with an answer: the one part of answered_by the server reads. */
export function agentTabOf(fields: Record<string, any>): boolean {
  return fields.answered_by?.agent_tab === true;
}

/** What a person is told when the recorded tab alone is refused. */
export const AGENT_TAB_REFUSED = "Answer it in a tab of your own.";

/** What the owner is told when a hosted assistant's question gets an answer that has a route. */
export const HOSTED_ANSWER_IN_PERSON = "The owner answers a hosted assistant's question themself: open the card on the web or the phone and answer it there.";

/** A card's refusal with the route counted in. One that the recorded tab alone causes says only what to do. */
export async function refusalOnRoute<B extends AnswerRoute>(by: B, refusalFor: (by: B) => Promise<string | null>): Promise<string | null> {
  if (!by.agent_tab) return refusalFor(by);
  return (await refusalFor({ ...by, agent_tab: undefined })) ?? ((await refusalFor(by)) ? AGENT_TAB_REFUSED : null);
}

/**
 * What follows an answer given over the one on record, or null when it tells the asking session nothing new: the app
 * can send one answer twice (a retry, a replay after a reload). The same answer counts only when it takes the
 * unconfirmed mark off, the rule the store follows (answerDecisionDraft). `row` is the row before the answer.
 */
export function newAnswerDetail(row: Marked, patch: Marked, answer: string | undefined, replaced: string | undefined): string | null {
  if (answer === replaced && !(row.answer_unconfirmed?.length && !patch.answer_unconfirmed?.length)) return null;
  return restatedAnswerDetail(answer, replaced);
}
type Marked = { answer_unconfirmed?: string[] };
