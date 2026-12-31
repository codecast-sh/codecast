// Signs a window in to the Acme world (../acmeWorld) with a token no server ever sees, hands the app the offline Convex
// client, sets the look and seeds the store. Runs before the app boots. Two callers: docs shots (./install) and the
// code-change gallery (packages/web/preview/changes).
import { DEFAULT_COLOR_THEME } from "../theme/colorTheme";
import { AUTH_JWT_STORAGE_KEY } from "../localAuth";
import { durableAuthStorage } from "../durableAuthStorage";
import { createLocalAuth } from "@platform/auth/web";
import { ACME_CONVEX_ADDRESS, createAcmeConvex, type AcmeAnswers } from "../acmeWorld/convexStub";
import { setDocsShotsConvex } from "./flag";

export type SampleLook = { theme: "light" | "dark"; style?: "modern" | "classic" | "minimal" };

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
/** Shaped like a Convex Auth access token so the principal tracker names the fixture viewer; never signed, never sent. */
const FIXTURE_TOKEN = [b64({ alg: "RS256", typ: "JWT" }), b64({ aud: "convex", iss: "https://shots.invalid", sub: "hero-u-me|docs-shots", exp: 4102444800 }), "docs-shots"].join(".");

export async function signInToAcme(answers: AcmeAnswers, { theme, style = "modern" }: SampleLook) {
  localStorage.setItem("codecast-theme", theme);
  localStorage.setItem("codecast-modern-style", style === "modern" ? "1" : "0");
  if (style === "minimal") localStorage.setItem("codecast-visual-style", "minimal");
  else localStorage.removeItem("codecast-visual-style");
  // Under both namespaces: the app's local signal reads the deployment URL's
  // (lib/localAuth), Convex Auth reads the stub client's address.
  for (const key of [AUTH_JWT_STORAGE_KEY, createLocalAuth(ACME_CONVEX_ADDRESS).jwtKey]) durableAuthStorage.setItem(key, FIXTURE_TOKEN);

  setDocsShotsConvex(createAcmeConvex(answers));

  const { seedDocsShots } = await import("./seed");
  seedDocsShots({ theme, modern_style: style === "modern", ...(style === "minimal" ? { visual_style: "minimal" } : {}), color_theme: DEFAULT_COLOR_THEME });
}
