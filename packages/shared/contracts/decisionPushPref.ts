// The "Decisions" push switch, read the same way by Convex (which decides
// whether a decision rings) and by the web and phone settings (which draw the
// switch). Decision notices used to ride the "Mentions" switch, so a person who
// turned mentions off also lost every card waiting on them. They now have their
// own key, and an absent key reads as the mentions switch: nobody's
// notifications change until they flip the new switch, and no backfill is needed.

/** Whether decision notices may reach this person: their own switch, else their mentions switch, else on. */
export function decisionPushOn(prefs: { decision?: boolean; mention?: boolean } | null | undefined): boolean {
  return prefs?.decision ?? prefs?.mention ?? true;
}
