// The "Decisions" push switches, read the same way by Convex (which decides
// whether a decision rings) and by the web and phone settings (which draw the
// switches). Decision notices used to ride the "Mentions" switch, so a person who
// turned mentions off also lost every card waiting on them. They now have their
// own key, and an absent key reads as the mentions switch: nobody's
// notifications change until they flip the new switch, and no backfill is needed.
//
// A decision shared out to a person because they cover its project (a
// teammate's question, decisionRouting.ts) has a switch of its own,
// "decision_areas", so muting those never mutes the cards a person's own agents
// ask. Absent, it follows the decision switch the same way.

type DecisionPrefs = { decision?: boolean; decision_areas?: boolean; mention?: boolean } | null | undefined;

/** Whether decision notices may reach this person: their own switch, else their mentions switch, else on. */
export function decisionPushOn(prefs: DecisionPrefs): boolean {
  return prefs?.decision ?? prefs?.mention ?? true;
}

/** Whether a decision shared out by area may reach this person: its own switch, else the decision switch. */
export function decisionAreasPushOn(prefs: DecisionPrefs): boolean {
  return prefs?.decision_areas ?? decisionPushOn(prefs);
}

/**
 * What flipping one switch must write down beside it: each still-unset switch
 * that follows the flipped one, pinned where it reads now, so muting mentions
 * no longer mutes decisions and muting decisions no longer mutes area decisions.
 */
export function decisionPrefPins(prefs: DecisionPrefs, flipping: string): { decision?: boolean; decision_areas?: boolean } {
  const pins: { decision?: boolean; decision_areas?: boolean } = {};
  if (flipping === "mention" && prefs?.decision === undefined) pins.decision = decisionPushOn(prefs);
  if ((flipping === "mention" || flipping === "decision") && prefs?.decision_areas === undefined) pins.decision_areas = decisionAreasPushOn(prefs);
  return pins;
}
