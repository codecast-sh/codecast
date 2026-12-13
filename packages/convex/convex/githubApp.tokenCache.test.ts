// A cached installation token keeps the permissions it was minted with. When an installation accepts new permissions,
// GitHub sends `new_permissions_accepted` and every cached token of that installation goes, so the next caller mints
// one that carries the grant instead of waiting out the old token's hour.

import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { forgetCachedTokens } from "./githubApp";

describe("forgetCachedTokens", () => {
  test("drops every cached token of the installation and no other", async () => {
    const t = {
      github_installation_tokens: [
        { _id: "tok_a", installation_id: 7, token: "a", expires_at: Date.now() + 3_600_000, permissions: { statuses: "read" } },
        { _id: "tok_b", installation_id: 7, repository: "acme/app", token: "b", expires_at: Date.now() + 3_600_000 },
        { _id: "tok_c", installation_id: 8, token: "c", expires_at: Date.now() + 3_600_000 },
      ],
    };
    const db = makeFakeDb(t);
    const dropped = await (forgetCachedTokens as any)._handler({ db }, { installation_id: 7 });
    expect(dropped).toBe(2);
    expect(t.github_installation_tokens.map((row) => row._id)).toEqual(["tok_c"]);
  });
});
