import { describe, expect, test } from "bun:test";
import { BLOCKED_BANNER_KINDS, classifyApiErrorBanner } from "./apiErrorBanner";

// What the headless SDK writes when a turn ends on authentication_failed, as
// the Union line hosts' daemon logs recorded it on 2026-11-13.
describe("the SDK's authentication failures", () => {
  test.each([
    "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare",
    "Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.",
    "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
  ])("park the session on auth: %s", (banner) => {
    expect(classifyApiErrorBanner(banner)).toBe("auth");
    expect(BLOCKED_BANNER_KINDS.has("auth")).toBe(true);
  });

  test("a safety stop behind the lead stays a safety stop", () => {
    expect(classifyApiErrorBanner('Failed to authenticate. API Error: 403 {"error":{"code":"misalignment_policy_violation"}}')).toBe("safety");
  });

  test("a reply that only says it failed to authenticate is no banner", () => {
    expect(classifyApiErrorBanner("Failed to authenticate with GitHub, so the branch is not pushed yet.")).toBeNull();
    expect(classifyApiErrorBanner("Failed to authenticate: the deploy key is missing on this host.")).toBeNull();
  });
});

// The account's subscription itself refuses the session: a lapsed plan or an
// organization that turned subscription access off. The SDK ends the turn on
// oauth_org_not_allowed and syncs the provider's sentence as the reply.
describe("subscription refusals", () => {
  test.each([
    "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)",
    "Claude Code can’t use your Claude subscription, usually because your plan has ended or a payment is past due",
    "Your organization has disabled Claude subscription access. Contact your admin.",
  ])("park the session on auth: %s", (banner) => {
    expect(classifyApiErrorBanner(banner)).toBe("auth");
  });

  test("a reply that discusses the subscription is no banner", () => {
    expect(classifyApiErrorBanner("Claude Code can use your Claude subscription once the plan renews.")).toBeNull();
    expect(classifyApiErrorBanner("The banner said Claude Code can't use your Claude subscription, so I switched accounts.")).toBeNull();
  });
});

test("a Codex session whose login changed under it is signed out, not merely stopped", () => {
  expect(classifyApiErrorBanner("⚠ Turn stopped: Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.")).toBe("auth");
});
