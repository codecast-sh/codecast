import { isVideoSrc, MEDIA_ORIGIN } from "@codecast/shared/contracts/castPlayer";
import { ConvexReactClient } from "convex/react";
import { installSignInRenewal } from "../../web/lib/signInRenewal";
import { countingWebSocket } from "./socketStats";
import { BOOT_SERVER } from "./serverConfig";
import { installServerFetch, serverWebSocket } from "./accessHeadersConfig";
import { STORE_SHOTS } from "./storeShots/flag";

// The stored server (lib/serverConfig), else the build's own: unset means
// EXPO_PUBLIC_CONVEX_URL or production, exactly as before. Read once at boot;
// switching servers reloads the app.
export const CONVEX_URL = BOOT_SERVER.convexUrl;

/** True when the person pointed this phone at a self-hosted server. */
export const IS_CUSTOM_SERVER = BOOT_SERVER.custom;

// Origin of CONVEX_URL, derived by regex — `new URL` is a Hermes trap.
export const CONVEX_ORIGIN = CONVEX_URL.replace(/^(https?:\/\/[^/?#]+).*$/i, "$1").toLowerCase();

/** True when an image src reaches no third party: a data: URI or an absolute
 *  URL on our own Convex storage origin (pasted transcript images, `cast image`
 *  uploads). Mirrors web's trustedImageOrigins policy; shared by the markdown
 *  renderer and the CastCanvas WebView sanitizer. */
export function isTrustedImageSrc(src: string): boolean {
  if (src.startsWith("data:")) return true;
  const m = /^(https?:\/\/[^/?#]+)(?:[/?#]|$)/i.exec(src);
  return !!m && m[1].toLowerCase() === CONVEX_ORIGIN;
}

/** A video a message may play without a tap to trust it: an upload in our own
 *  storage or on our media host (`cast image clip.mp4`). */
export function isTrustedVideoSrc(src: string): boolean {
  if (!isVideoSrc(src)) return false;
  const m = /^(https?:\/\/[^/?#]+)(?:[/?#]|$)/i.exec(src);
  const origin = m?.[1].toLowerCase();
  return origin === CONVEX_ORIGIN || origin === MEDIA_ORIGIN;
}

// On a self-hosted server, every request to it carries its access headers
// (lib/accessHeadersConfig), before anything here or in the auth library
// fetches.
if (!STORE_SHOTS) installServerFetch();

// Store shots mode (lib/storeShots/flag) swaps in an offline stub: the app
// renders the fixture world and no socket opens.
export const convex: ConvexReactClient = STORE_SHOTS
  ? require("./storeShots/convexStub").storeShotsConvex
  : installSignInRenewal(new ConvexReactClient(CONVEX_URL, {
      unsavedChangesWarning: false,
      webSocketConstructor: countingWebSocket(serverWebSocket()),
    }));
