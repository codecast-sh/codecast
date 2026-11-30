// ct-103840: the session list's PR chip reads session.pr_status.state, which the
// server writes from foldShepherdState; the transcript pill reads the
// pullRequests row through prRowState. One pull request row must read as the
// same state through both, or the person is told two different things.
import { describe, expect, test } from "bun:test";
import { foldShepherdState } from "@codecast/shared/contracts";
import { prRowState } from "../prPill";

// GitHub's own report for a PR whose branch is behind its base while a
// required review is missing: mergeable_state is "blocked", not "behind",
// and the compare API's behind_by is what says the branch is behind.
const behindButBlocked = {
  state: "open" as const,
  mergeable: true,
  mergeable_state: "blocked",
  behind_by: 3,
  checks_state: "success",
  review_decision: "review_required",
};

// GitHub can report mergeable: false before mergeable_state settles on "dirty".
const conflictingNotYetDirty = {
  state: "open" as const,
  mergeable: false,
  mergeable_state: "blocked",
  checks_state: "success",
  review_decision: "review_required",
};

describe("a pull request reads the same in the session list and in the transcript", () => {
  test("behind its base while GitHub reports blocked", () => {
    expect(foldShepherdState(behindButBlocked)).toBe("behind");
    expect(prRowState(behindButBlocked)).toBe(foldShepherdState(behindButBlocked));
  });

  test("not mergeable while GitHub reports blocked", () => {
    expect(foldShepherdState(conflictingNotYetDirty)).toBe("conflicts");
    expect(prRowState(conflictingNotYetDirty)).toBe(foldShepherdState(conflictingNotYetDirty));
  });
});
