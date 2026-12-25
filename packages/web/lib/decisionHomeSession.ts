import { createContext } from "react";

/** The session whose own pane draws a decision card, docked above its composer
 *  or in its transcript (ConversationView provides it). The session is already
 *  in front of the person there, so the card links to no session and an answer
 *  in their own words opens none (useOpenSessionAfterTalk). */
export const DecisionHomeSessionContext = createContext<string | null>(null);
