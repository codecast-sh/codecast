// Dev builds only (src/main.tsx loads it under import.meta.env.DEV, so a
// production bundle never contains it). A signed-out dev origin offers a
// function that asks its own dev server for a session (plugins/devSignIn).
// `cast browser open` calls it with the server's secret, which only this
// machine's user can read, so an agent opening the URL `cast dev` printed lands
// signed in (ct-101742). A page opened by hand stays signed out.
//
// The dev server's session ends with the server, so a page that holds one offers
// the function too: the next `cast browser open` keeps it or brings a new one. A
// plain load asks nothing and never reloads, and a sign-in that came any other
// way (by hand, `cast app as-user`) is never offered for or replaced.
//
// Sign-in pages offer nothing, so the signed-out flows stay testable: sign
// out, and /login stays signed out until you open an app page again.
import { parseAccessIdentity } from "@platform/auth/web";
import { DEV_SESSION_HEADER, DEV_SESSION_PATH, DEV_SIGN_IN_GLOBAL } from "../../shared/contracts/devSession";
import { AUTH_JWT_STORAGE_KEY, AUTH_REFRESH_TOKEN_STORAGE_KEY } from "./localAuth";
import { durableAuthStorage, readDurableAuthValue } from "./durableAuthStorage";
import { markDeviceSetupSeen } from "./deviceSetup";

const SIGNED_OUT_PAGES = /^\/(login|signup|forgot-password|reset-password|auth|oauth)(\/|$)/;

/** The id of the session the dev server handed this origin. */
const DEV_SESSION_KEY = "__castDevSession";
/** Set for the one reload that follows a sign-in, so that the page comes back settled. */
const JUST_ASKED_KEY = "__castDevSessionAsked";

type Holding = { by: "nobody" } | { by: "dev-server"; session: string } | { by: "someone" };

/** Whose sign-in this page holds. */
async function holding(): Promise<Holding> {
  const jwt = await readDurableAuthValue(AUTH_JWT_STORAGE_KEY).catch(() => null);
  if (!jwt) return { by: "nobody" };
  const kept = localStorage.getItem(DEV_SESSION_KEY);
  return kept && parseAccessIdentity(jwt)?.subject.split("|")[1] === kept ? { by: "dev-server", session: kept } : { by: "someone" };
}

/** Why the page is still signed out, or null once a reload will find it signed in. */
async function signIn(secret: string): Promise<string | null> {
  // Asked again here: the person may have signed in since the page loaded.
  const now = await holding();
  if (now.by === "someone") return null;
  const headers: Record<string, string> = { [DEV_SESSION_HEADER]: secret };
  if (now.by === "dev-server") headers["x-dev-session"] = now.session;
  const res = await fetch(DEV_SESSION_PATH, { method: "POST", headers });
  const body = await res.json();
  if (!res.ok) return String(body.error);
  if (!body.keep) {
    // Minting takes seconds, and a sign-in made meanwhile stays.
    if ((await holding()).by === "someone") return null;
    durableAuthStorage.setItem(AUTH_JWT_STORAGE_KEY, body.token);
    durableAuthStorage.setItem(AUTH_REFRESH_TOKEN_STORAGE_KEY, body.refreshToken);
    if (body.session) localStorage.setItem(DEV_SESSION_KEY, body.session);
    else localStorage.removeItem(DEV_SESSION_KEY);
    // A dev origin is not a new device: no "Set up this browser" over the page.
    markDeviceSetupSeen();
  }
  sessionStorage.setItem(JUST_ASKED_KEY, "1");
  return null;
}

export async function offerDevSignIn(): Promise<void> {
  const justAsked = sessionStorage.getItem(JUST_ASKED_KEY) !== null;
  sessionStorage.removeItem(JUST_ASKED_KEY);
  const { by } = await holding();
  const offers = !SIGNED_OUT_PAGES.test(location.pathname) && (by === "nobody" || (by === "dev-server" && !justAsked));
  (window as unknown as Record<string, unknown>)[DEV_SIGN_IN_GLOBAL] = offers ? signIn : null;
}
