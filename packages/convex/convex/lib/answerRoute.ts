// How an answer reached its card, beside whose name it is in: `via` the
// session that carried it, `agent_tab` the kind of tab, when the app reported
// one. No route on a row means it is not known.

import type { Id } from "../_generated/dataModel";

export type AnswerRoute = { via?: Id<"conversations">; agent_tab?: boolean };

/** Whether an answer has a route: a card that takes only its person's own answer refuses it. */
export function carriedByAgent(by: { via?: unknown; agent_tab?: boolean } | null | undefined): boolean {
  return !!by && (!!by.via || by.agent_tab === true);
}

/** The answered_by a row keeps: who, and the route. */
export function answeredByStamp<K extends string>(by: { kind: K; id: string } & AnswerRoute): { kind: K; id: string } & AnswerRoute {
  return { kind: by.kind, id: by.id, ...(by.via ? { via: by.via } : {}), ...(by.agent_tab ? { agent_tab: true } : {}) };
}

/** The route the app sends with an answer: the one part of answered_by the server reads. */
export function agentTabOf(fields: Record<string, any>): boolean {
  return fields.answered_by?.agent_tab === true;
}

/** What a person is told when the recorded tab alone is refused. */
export const AGENT_TAB_REFUSED = "Answer it in a tab of your own.";
