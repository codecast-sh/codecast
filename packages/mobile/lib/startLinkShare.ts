// The new-session sheet's Share summary (components/session/StartLinkNotice)
// is a choice to share with the team of the folder and machine it was made
// on: the create shares into whichever team the session's folder belongs to
// (convex dispatch.createSession, buildCreationShare). So the press is held
// with the place it was made for, and a change of folder or machine drops it
// rather than sharing with a team the person never chose.

/** The place a Share summary press was made for. */
export const shareKeyOf = (path: string, deviceId: string | null | undefined): string => `${path.trim()}\n${deviceId ?? ''}`;

/** Whether the session is shared as a summary: only when the press was made for the folder and machine picked now. */
export const sharesSummary = (pressedFor: string | null, path: string, deviceId: string | null | undefined): boolean =>
  pressedFor != null && pressedFor === shareKeyOf(path, deviceId);
