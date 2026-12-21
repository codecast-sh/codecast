import { describe, expect, test } from "bun:test";
import { APP_DESCRIPTORS, tokenCreateUrl } from "./appDescriptors";

describe("tokenCreateUrl: where the person makes the token", () => {
  test("fills the host the person typed, else its default, without a doubled slash", () => {
    const s = APP_DESCRIPTORS.sentry;
    expect(tokenCreateUrl(s.tokenHelp!.createUrl, s.tokenConfig!, {})).toBe("https://sentry.io/settings/account/api/auth-tokens/");
    expect(tokenCreateUrl(s.tokenHelp!.createUrl, s.tokenConfig!, { host: "https://sentry.acme.dev/ " })).toBe("https://sentry.acme.dev/settings/account/api/auth-tokens/");
    const p = APP_DESCRIPTORS.posthog;
    expect(tokenCreateUrl(p.tokenHelp!.createUrl, p.tokenConfig!, { host: "https://eu.posthog.com" })).toBe("https://eu.posthog.com/settings/user-api-keys");
  });
  test("a self-hosted vendor's key page is on the address the person typed", () => {
    const k = APP_DESCRIPTORS.kaneo;
    expect(k.endpoint?.required).toBe(true);
    expect(tokenCreateUrl(k.tokenHelp!.createUrl, [], { base_url: "https://kaneo.example.com/" })).toBe("https://kaneo.example.com/dashboard/settings/account/developer");
  });
  test("every token-paste vendor that needs a token says where to make it and with which scopes", () => {
    for (const d of Object.values(APP_DESCRIPTORS)) {
      if (d.connectKind !== "token-paste" || d.tokenOptional) continue;
      // A key that carries no scopes (it acts as its owner) says so instead of listing none.
      expect(d.tokenHelp?.unscoped ? true : d.tokenHelp?.scopes.length).toBeTruthy();
      expect(d.tokenHelp?.createUrl).toBeTruthy();
    }
  });
});
