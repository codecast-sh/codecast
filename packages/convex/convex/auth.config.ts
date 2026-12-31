import { createAuthHttpConfig } from "@platform/auth/convex";
import { SIGN_IN_KEYS_PATH, signInIssuer } from "./lib/httpPaths";

const site = process.env.CONVEX_SITE_URL;

// The library's issuer, and beside it the one the key service signs for
// (lib/signInTokens.ts). The second is always listed: its key set is empty
// until a deployment has such a key, and is read only for a token that names it.
export default {
  providers: [
    ...createAuthHttpConfig(site).providers,
    {
      type: "customJwt" as const,
      applicationID: "convex",
      issuer: signInIssuer(site!),
      jwks: `${site}${SIGN_IN_KEYS_PATH}`,
      algorithm: "RS256" as const,
    },
  ],
};
