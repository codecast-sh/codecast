// The grammar of a public handle. Pure, so the web server can tell a path that
// can never be a profile without asking the backend (web server/routeStatus.ts).

// Handles live at the ROOT (/<handle>), sharing the URL namespace with every
// top-level route. React Router still serves real routes (static beats dynamic),
// but a handle matching one would be an unreachable, confusing profile — so block
// them. KEEP IN SYNC with the top-level <Route> paths in web/src/App.tsx; add any
// new first-segment route here. Plus product nouns we don't want impersonated.
export const RESERVED_USERNAMES = new Set([
  // Top-level route segments (web/src/App.tsx)
  "about", "features", "documentation", "privacy", "security", "support", "terms",
  "login", "signup", "signin", "logout", "forgot-password", "reset-password", "confirm", "auth",
  "join", "inbox", "feed", "search", "notifications", "conversation", "docs", "plans",
  "tasks", "projects", "goals", "workflows", "routines", "schedules", "sessions", "resources", "team",
  "admin", "config", "memory", "dashboard", "explore", "timeline", "windows", "orchestration",
  "roadmap", "cli", "share", "commit", "pr", "review", "palette", "people", "call-panel", "settings",
  "pricing", "blog", "a", "simple", "welcome",
  // A trial project's cards (web /trial, convex lineTrial.ts).
  "trial",
  // Hosted mode's page names, which redirect to their pages (web
  // lib/laneRedirect.ts PAGE_ALIASES), renamed pages' old roots (web
  // lib/renamedPages.ts), and the pages they name.
  "approvals", "plan", "mail", "integrations", "initiatives", "questions", "triggers", "assistant",
  // The Org screen and the company document's old address, which redirects to it.
  "org", "company",
  // The non-developer funnel's address (/everyone, the landing's For everyone).
  "everyone",
  // Product nouns / safety
  "u", "api", "teams", "codecast", "help", "status", "me", "you", "new", "null", "undefined",
]);

// Lowercase, 3–30 chars, alnum + single internal dashes, must start/end alnum.
// Returns the normalized handle or an error string.
export function normalizeUsername(raw: string): { username?: string; error?: string } {
  const username = raw.trim().toLowerCase();
  if (username.length < 3) return { error: "Username must be at least 3 characters" };
  if (username.length > 30) return { error: "Username must be at most 30 characters" };
  if (!/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9]))*$/.test(username))
    return { error: "Use lowercase letters, numbers, and single dashes (no leading/trailing dash)" };
  if (RESERVED_USERNAMES.has(username)) return { error: "That username is reserved" };
  return { username };
}
