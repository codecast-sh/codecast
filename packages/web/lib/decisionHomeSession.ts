import { createContext } from "react";

/** The session whose own pane draws a decision card (ThreadDecisionCard), where
 *  its composer is the way to talk, so the card links to no session. */
export const DecisionHomeSessionContext = createContext<string | null>(null);
