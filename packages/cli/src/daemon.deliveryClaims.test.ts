import { afterEach, describe, expect, test } from "bun:test";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";

afterEach(cleanupFixtures);

// `cast send --cancel` reads a recent claim as "being delivered". The scan
// claims every row it is handed before deciding to skip it, so only the
// attempt's own claims may stamp the row; and a send cancelled while an
// attempt ran must not be pasted by it.
describe("a delivery's claims", () => {
  test("the scan claims without a stamp; the attempt admits once and re-checks before its paste", async () => {
    const f = fixture();
    f.state.menu = null;
    await f.scan([{ _id: "a", content: "continue" }]);
    expect(f.bodies).toEqual(["continue"]);
    expect(f.claims.slice(0, 2)).toEqual(["scan:a", "claim:a"]);
    expect(f.claims.slice(2).length).toBeGreaterThan(0);
    expect(new Set(f.claims.slice(2))).toEqual(new Set(["paste:a"]));
  }, 30_000); // loads the delivery path: 5 s is not enough on a busy machine

  test("a send cancelled after the attempt was admitted is not pasted", async () => {
    const f = fixture();
    f.state.menu = null;
    f.hooks.refuse = (use?: string) => use === "paste";
    await f.scan([{ _id: "a", content: "continue" }]);
    expect(f.bodies).toEqual([]);
  });
});
