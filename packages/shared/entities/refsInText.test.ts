import { expect, test } from "bun:test";
import { splitAtEntityRefs } from "./index";

test("a line is cut at the ids it names and loses nothing", () => {
  expect(splitAtEntityRefs("Take over pl-1350, then ct-42.")).toEqual(["Take over ", { id: "pl-1350" }, ", then ", { id: "ct-42" }, "."]);
  expect(splitAtEntityRefs("No ids here")).toEqual(["No ids here"]);
  expect(splitAtEntityRefs("")).toEqual([]);
});
