// Convex-shaped ids: several surfaces skip their queries for a stub id, so a
// fixture with a readable id would never reach the backend it is testing.
export const fixtureId = (tag: string) => tag.toLowerCase().replace(/[^a-z0-9]/g, "").padEnd(32, "0").slice(0, 32);
export const VIEWER_ID = fixtureId("degradeviewer");
export const TEAM_ID = fixtureId("degradeteam");
