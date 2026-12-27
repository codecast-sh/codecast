// Dev builds only (src/main.tsx loads it under import.meta.env.DEV, so a
// production bundle never contains it). A signed-out dev origin offers a
// function that asks its own dev server for a session (plugins/devSignIn).
// `cast browser open` calls it with the server's secret, which only this
// machine's user can read, so an agent opening the URL `cast dev` printed lands
// signed in (ct-101742). A page opened by hand stays signed out.
//
// Sign-in pages offer nothing, so the signed-out flows stay testable: sign
// out, and /login stays signed out until you open an app page again.
import { DEV_SESSION_HEADER, DEV_SESSION_PATH, DEV_SIGN_IN_GLOBAL } from "../../shared/contracts/devSession";
import { AUTH_JWT_STORAGE_KEY, AUTH_REFRESH_TOKEN_STORAGE_KEY } from "./localAuth";
import { durableAuthStorage, readDurableAuthValue } from "./durableAuthStorage";
import { markDeviceSetupSeen } from "./deviceSetup";

const SIGNED_OUT_PAGES = /^\/(login|signup|forgot-password|reset-password|auth|oauth)(\/|$)/;

/** Why the page is still signed out, or null once the session is stored and a reload will use it. */
async function signIn(secret: string): Promise<string | null> {
  const res = await fetch(DEV_SESSION_PATH, { method: "POST", headers: { [DEV_SESSION_HEADER]: secret } });
  const body = await res.json();
  if (!res.ok) return String(body.error);
  durableAuthStorage.setItem(AUTH_JWT_STORAGE_KEY, body.token);
  durableAuthStorage.setItem(AUTH_REFRESH_TOKEN_STORAGE_KEY, body.refreshToken);
  // A dev origin is not a new device: no "Set up this browser" over the page.
  markDeviceSetupSeen();
  return null;
}

export async function offerDevSignIn(): Promise<void> {
  const signedOut = !SIGNED_OUT_PAGES.test(location.pathname) && !(await readDurableAuthValue(AUTH_JWT_STORAGE_KEY).catch(() => null));
  (window as unknown as Record<string, unknown>)[DEV_SIGN_IN_GLOBAL] = signedOut ? signIn : null;
}
