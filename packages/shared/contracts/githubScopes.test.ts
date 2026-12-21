import { describe, expect, test } from "bun:test";
import {
  GITHUB_CONNECT_SCOPES,
  GITHUB_LEGACY_SCOPES,
  GITHUB_SIGN_IN_SCOPES,
  githubAccessAdvice,
  githubAccessGap,
  githubConnectOffer,
  githubGrantedScopes,
  githubScopeGranted,
  githubTokenFor,
  parseGithubScopes,
} from "./githubScopes";

// Built from pieces: no token-shaped literal in the repo.
const TOKEN = ["tok", "for", "test"].join("-");

describe("what sign-in and connect ask for", () => {
  test("sign-in asks for the basic profile only", () => {
    expect(GITHUB_SIGN_IN_SCOPES.join(" ")).toBe("read:user user:email");
  });
  test("the connect step adds repo and read:org", () => {
    expect(GITHUB_CONNECT_SCOPES.join(" ")).toBe("read:user user:email repo read:org");
  });
});

describe("parseGithubScopes", () => {
  test("reads GitHub's comma list and a space list the same way", () => {
    expect(parseGithubScopes("read:user,user:email")).toEqual(["read:user", "user:email"]);
    expect(parseGithubScopes("read:user user:email repo")).toEqual(["read:user", "user:email", "repo"]);
  });
  test("nothing granted is an empty list, and junk is ignored", () => {
    expect(parseGithubScopes("")).toEqual([]);
    expect(parseGithubScopes(undefined)).toEqual([]);
    expect(parseGithubScopes(42)).toEqual([]);
  });
});

describe("a basic-only token", () => {
  const user = { github_access_token: TOKEN, github_scopes: ["read:user", "user:email"] };
  test("answers like no token for repo and for read:org", () => {
    expect(githubTokenFor(user, "repo")).toBeNull();
    expect(githubTokenFor(user, "read:org")).toBeNull();
    expect(githubTokenFor({}, "repo")).toBeNull();
    expect(githubTokenFor(null, "repo")).toBeNull();
  });
  test("is offered the connect step, and an unlinked account is offered linking", () => {
    expect(githubConnectOffer({ github_id: "1", github_scopes: githubGrantedScopes(user) }, "repo")).toBe("connect");
    expect(githubConnectOffer({ github_id: "1", github_scopes: githubGrantedScopes(user) }, "read:org")).toBe("connect");
    expect(githubConnectOffer({ github_scopes: [] }, "repo")).toBe("link");
    expect(githubConnectOffer(null, "read:org")).toBe("link");
  });
});

describe("a token stored before scopes were recorded", () => {
  const legacy = { github_access_token: TOKEN };
  test("holds today's wide grant: every feature works, nobody signs in again", () => {
    expect(githubGrantedScopes(legacy)).toEqual([...GITHUB_LEGACY_SCOPES]);
    expect(GITHUB_LEGACY_SCOPES).toEqual(["read:user", "user:email", "repo", "read:org"]);
    expect(githubTokenFor(legacy, "repo")).toBe(TOKEN);
    expect(githubTokenFor(legacy, "read:org")).toBe(TOKEN);
  });
  test("the app sees the wide scopes and offers nothing", () => {
    expect(githubConnectOffer({ github_id: "1", github_scopes: githubGrantedScopes(legacy) }, "repo")).toBeNull();
    expect(githubConnectOffer({ github_id: "1", github_scopes: githubGrantedScopes(legacy) }, "read:org")).toBeNull();
  });
  test("a user row cached before the field existed offers nothing until the live row arrives", () => {
    // No github_scopes key at all: the app's IndexedDB copy from before this change.
    expect(githubConnectOffer({ github_id: "1" }, "repo")).toBeNull();
    expect(githubConnectOffer({ github_id: "1", github_scopes: null }, "read:org")).toBeNull();
    // The server always says: an explicit basic list is basic, an explicit empty list is no token.
    expect(githubConnectOffer({ github_id: "1", github_scopes: ["read:user", "user:email"] }, "repo")).toBe("connect");
    expect(githubConnectOffer({ github_id: "1", github_scopes: [] }, "repo")).toBe("connect");
  });
  test("no token holds no scopes, whatever is recorded beside it", () => {
    expect(githubGrantedScopes({})).toEqual([]);
    expect(githubGrantedScopes({ github_scopes: ["repo"] })).toEqual([]);
    expect(githubTokenFor({ github_scopes: ["repo"] }, "repo")).toBeNull();
  });
});

describe("a connected token", () => {
  test("holds repo and read:org", () => {
    const user = { github_access_token: TOKEN, github_scopes: [...GITHUB_CONNECT_SCOPES] };
    expect(githubTokenFor(user, "repo")).toBe(TOKEN);
    expect(githubTokenFor(user, "read:org")).toBe(TOKEN);
  });
  test("a broader org scope covers read:org, and repo covers nothing else", () => {
    expect(githubScopeGranted(["admin:org"], "read:org")).toBe(true);
    expect(githubScopeGranted(["repo"], "read:org")).toBe(false);
    expect(githubScopeGranted(["read:org"], "repo")).toBe(false);
  });
});

describe("the refusal wording for a person without the scope", () => {
  const basic = { github_id: "1", github_access_token: TOKEN, github_scopes: ["read:user", "user:email"] };
  test("not linked at all is told to connect GitHub", () => {
    expect(githubAccessGap({}, "repo")).toBe("link");
    expect(githubAccessGap(null, "repo")).toBe("link");
    expect(githubAccessAdvice("link", "repo")).toBe("Connect GitHub in Settings > Accounts");
  });
  test("a profile-only person is told to allow repo access, never to connect GitHub", () => {
    expect(githubAccessGap(basic, "repo")).toBe("connect");
    expect(githubAccessAdvice("connect", "repo")).toBe("Allow repo access in Settings > Accounts");
  });
  test("a missing read:org says org access", () => {
    expect(githubAccessGap({ ...basic, github_scopes: ["read:user", "repo"] }, "read:org")).toBe("connect");
    expect(githubAccessAdvice("connect", "read:org")).toBe("Allow org access in Settings > Accounts");
  });
  test("a person holding the scope, or a legacy wide token, has no gap", () => {
    expect(githubAccessGap({ ...basic, github_scopes: [...GITHUB_CONNECT_SCOPES] }, "repo")).toBeNull();
    expect(githubAccessGap({ github_id: "1", github_access_token: TOKEN }, "read:org")).toBeNull();
  });
});
