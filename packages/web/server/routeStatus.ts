import { matchPath } from "react-router";
import { ROUTES } from "../src/routes.manifest";
import { isMissingMarketingPage } from "../lib/seoRoutes";
import { normalizeUsername } from "@codecast/convex/convex/lib/username";

/**
 * What the SPA shell answers for a path that no server route or static file
 * took. The app's own route table decides, so a page added to App.tsx (and so
 * to the manifest, which routes.manifest.test.ts keeps in step) answers 200
 * with no edit here.
 *
 *  - "page":    a route the app draws.
 *  - "missing": nothing in the app answers it, or a content folder's slug no
 *               page has (isMissingMarketingPage). Sent with a 404 so a stray
 *               address is no soft 404 that search engines count as a
 *               duplicate of the home page.
 *  - "profile": only the root ":username" catch-all matches. Whether it is a
 *               page depends on whether that handle has a public profile.
 */
export type ShellRoute = "page" | "missing" | "profile";

const PROFILE = ":username";
const APP_PATTERNS = ROUTES.filter((r) => r.path !== PROFILE).map((r) => `/${r.path}`);

export function shellRoute(pathname: string): ShellRoute {
  if (isMissingMarketingPage(pathname)) return "missing";
  if (APP_PATTERNS.some((path) => matchPath({ path, end: true }, pathname))) return "page";
  return matchPath({ path: `/${PROFILE}`, end: true }, pathname) ? "profile" : "missing";
}

/**
 * The status the shell goes out with. `profileExists` asks the backend about a
 * handle: true or false when it answered, null when it could not, and then the
 * page keeps its 200 so a backend hiccup never turns a real profile into a 404.
 * A segment that the handle grammar rejects (/wp-login.php, /.env, /robots.txt)
 * can never be a profile, so it is a 404 without asking the backend.
 */
export async function shellStatus(
  pathname: string,
  profileExists: (username: string) => Promise<boolean | null>,
): Promise<200 | 404> {
  const route = shellRoute(pathname);
  if (route === "page") return 200;
  if (route === "missing") return 404;
  let username: string;
  try {
    username = decodeURIComponent(pathname.replace(/^\/+|\/+$/g, ""));
  } catch {
    return 404;
  }
  if (normalizeUsername(username).error) return 404;
  return (await profileExists(username)) === false ? 404 : 200;
}
