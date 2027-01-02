import { expect, test } from "bun:test";
import { machineCopies } from "./machineCopies";

test("machineCopies: a records machine gets renewals and no home, a CI machine no sign-ins, any other machine both", () => {
  expect(machineCopies({ reserved_for: "Records until spring" })).toEqual({ signIns: "renewals", home: false });
  expect(machineCopies({ reserved_for: "ci: pool" })).toEqual({ signIns: "none", home: true });
  for (const reserved_for of [undefined, null, "", "build line"]) expect(machineCopies({ reserved_for })).toEqual({ signIns: "all", home: true });
});
