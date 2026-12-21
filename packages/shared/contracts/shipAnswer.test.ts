import { expect, test } from "bun:test";
import { optionIsShip, shipOption } from "./shipAnswer";
import { optionVerdict } from "./changeVerdict";

test("a yes to merging is Ship, Approve merge, or an option tagged (Ship)", () => {
  expect(["Ship", "Approve merge", "Ship it as built", "Agents may answer them, as built (Ship)"].map(optionIsShip)).toEqual([true, true, true, true]);
  expect(["Drop the floor (Revise)", "Leave things as they are (Drop)", "Shipping later"].map(optionIsShip)).toEqual([false, false, false]);
});

test("an option posted with a route is a Ship only when its route is Ship, whatever its words", () => {
  expect(shipOption({ label: "Yes, ship it all as built", route: "ship" })).toBe(true);
  expect(shipOption({ label: "Ship the teammate list, hold request sharing", route: "revise" })).toBe(false);
  expect(shipOption({ label: "Ship it" })).toBe(true);
});

test("an option's verdict is its route when it has one, else its words", () => {
  expect(optionVerdict({ label: "Yes, ship it all as built", route: "ship" })).toBe("ship");
  expect(optionVerdict({ label: "Ship the teammate list, hold request sharing", route: "revise" })).toBe("revise");
  expect(optionVerdict({ label: "Start it", route: "A" })).toBeNull();
  expect(optionVerdict({ label: "Drop it" })).toBe("drop");
});
