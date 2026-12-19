import { describe, expect, test } from "bun:test";
import { applyOptionRoutes } from "./decideOptions";

describe("--option-route", () => {
  test("gives option n the gate edge it takes, a verdict or a gate key", () => {
    const options: Array<{ label: string; route?: string }> = [{ label: "Yes, ship it all as built" }, { label: "Not now" }, { label: "Start it" }];
    applyOptionRoutes(options, ["1=Ship", "2=drop", "3=A"]);
    expect(options.map((o) => o.route)).toEqual(["ship", "drop", "A"]);
  });
  test("refuses a route for an option the card lacks, or no route at all", () => {
    expect(() => applyOptionRoutes([{ route: undefined }], ["2=ship"])).toThrow(/no option 2/);
    expect(() => applyOptionRoutes([{ route: undefined }], ["ship"])).toThrow(/expects n=ship/);
  });
});
