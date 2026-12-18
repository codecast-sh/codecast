import { expect, test } from "bun:test";
import { optionIsShip } from "./shipAnswer";

test("a yes to merging is Ship, Approve merge, or an option tagged (Ship)", () => {
  expect(["Ship", "Approve merge", "Ship it as built", "Agents may answer them, as built (Ship)"].map(optionIsShip)).toEqual([true, true, true, true]);
  expect(["Drop the floor (Revise)", "Leave things as they are (Drop)", "Shipping later"].map(optionIsShip)).toEqual([false, false, false]);
});
