import { describe, expect, test } from "bun:test";
import { alignGateChoices, gateMirror, gateResponseOf, optionMoves } from "./gateChoices";
import { matchGateChoice, ownWordsOf } from "@codecast/shared/contracts/gateReply";

const gate = [{ key: "S", label: "[S] Ship", target: "trial_ship" }, { key: "R", label: "[R] Revise", target: "revise_build" }, { key: "D", label: "[D] Drop", target: "trial_drop" }];

describe("alignGateChoices", () => {
  test("a session's own options route by label, in the order it wrote them", () => {
    expect(alignGateChoices([{ label: "Drop" }, { label: "Ship" }], gate).map((c) => c?.key ?? null)).toEqual(["D", "S"]);
  });
  test("an option in the session's own words routes by its verdict", () => {
    expect(alignGateChoices([{ label: "Ship it as is" }, { label: "Revise: rewrite the close note first" }, { label: "Drop the fix" }], gate).map((c) => c?.key ?? null)).toEqual(["S", "R", "D"]);
  });
  test("a proposal gate's own labels lead the session's words", () => {
    const proposal = [{ key: "A", label: "[A] Build it", target: "approve" }, { key: "R", label: "[R] Revise", target: "revise_proposal" }, { key: "N", label: "[N] Not now", target: "drop_proposal" }];
    expect(alignGateChoices([{ label: "Build it: the prompt change only" }, { label: "Not now" }], proposal).map((c) => c?.key ?? null)).toEqual(["A", "N"]);
  });
  test("an option tagged with its verdict at the end routes by that verdict, whatever it leads with (sd-7221)", () => {
    const options = [{ label: "Agents may answer them, as built (Ship)" }, { label: "Drop the floor, answer from 0.4 (Revise)" }, { label: "Leave things as they are [Drop]" }];
    expect(alignGateChoices(options, gate).map((c) => c?.key ?? null)).toEqual(["S", "R", "D"]);
  });
  test("the run's mirror gives every option tagged with one verdict that verdict's edge, so answer index 0 is Ship", () => {
    const options = [{ label: "Agents may answer them, as built (Ship)" }, { label: "Only posts scoring 0.4 or more (Revise)" }, { label: "A person approves each one (Revise)" }, { label: "Leave things as they are (Drop)" }];
    const mirror = gateMirror(options, gate);
    expect(mirror.map((c) => c.key)).toEqual(["S", "R", "R", "D"]);
    expect(mirror[0].target).toBe("trial_ship");
  });
  // sd-7330: "Yes, ship it all as built" names no verdict, and its words alone routed it nowhere.
  test("in a run's mirror an option posted with a route takes that edge, whatever its words or order", () => {
    const options = [
      { label: "Ship the teammate list, hold request sharing", route: "revise" },
      { label: "Yes, ship it all as built", route: "ship" },
      { label: "No, keep things as they are", route: "drop" },
      { label: "Start the holdout", route: "S" },
    ];
    expect(gateMirror(options, gate).map((c) => c.target)).toEqual(["revise_build", "trial_ship", "trial_drop", "trial_ship"]);
    expect(gateMirror([{ label: "Ship it", route: "hold" }], gate)[0].key).toBe("");
  });
  test("a route reorders nothing outside the gate mirror (optionMoves still follows words)", () => {
    expect(optionMoves([{ label: "Ship it" }, { label: "Drop it" }], [{ label: "Drop it", route: "drop" }, { label: "Ship it", route: "ship" }] as any)).toEqual([1, 0]);
  });
  test("an option that names no edge carries no key", () => {
    expect(alignGateChoices([{ label: "Ask Jason first" }], gate)).toEqual([null]);
  });
});

describe("optionMoves", () => {
  test("each old option follows its words to its new place; one no new option says is gone", () => {
    const before = [{ label: "Ship the separate read" }, { label: "Let the agent handle it" }, { label: "Drop it" }];
    expect(optionMoves(before, [before[1], before[0], before[2]])).toEqual([1, 0, 2]);
    expect(optionMoves(before, [{ label: "Let the agent handle it" }, { label: "Drop it" }])).toEqual([undefined, 0, 1]);
  });
});

describe("gateResponseOf", () => {
  const approve = [{ key: "A", label: "[A] Approve", target: "exit" }, { key: "R", label: "[R] Revise", target: "revise" }];
  test("a person's own words never choose an option, even when they open with its key", () => {
    for (const words of ["A few concerns before this goes: who reads the log?", "a few more cases first", "R why not wait?"]) {
      const reply = gateResponseOf(undefined, words, words, false);
      expect(ownWordsOf(reply)).toBe(words);
      expect(matchGateChoice(reply, approve)).toBeUndefined();
    }
  });
  test("words that name a key outright still route to it (a dispatcher's gather, a deliberate pick)", () => {
    expect(matchGateChoice(gateResponseOf(undefined, "R: gather more evidence first", undefined, false), approve)?.key).toBe("R");
    expect(matchGateChoice(gateResponseOf(undefined, "[A] fine by me", undefined, false), approve)?.key).toBe("A");
    expect(matchGateChoice(gateResponseOf(undefined, "a", undefined, false), approve)?.key).toBe("A");
  });
  test("an answer with no words and no option (a form card's values) still hands over its label, so the run resumes", () => {
    expect(gateResponseOf(undefined, undefined, "env=prod; n=3", false)).toBe("env=prod; n=3");
  });
  test("a picked option routes by its key, with the note after it", () => {
    expect(matchGateChoice(gateResponseOf("A", undefined, "[A] Approve", true), approve)?.key).toBe("A");
    expect(gateResponseOf("R", "tighten the copy", "[R] Revise", true)).toBe("R: tighten the copy");
    expect(gateResponseOf(undefined, undefined, "Leave it", true)).toBe("Leave it");
  });
  test("a note beside a picked option that names no edge is the person's own words, never a key", () => {
    const reply = gateResponseOf("", "A few concerns", "Let the agent handle it", true);
    expect(ownWordsOf(reply)).toBe("A few concerns");
    expect(matchGateChoice(reply, approve)).toBeUndefined();
  });
});
