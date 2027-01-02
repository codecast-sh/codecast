import { expect, test } from "bun:test";
import { tActive } from "@codecast/shared/i18n";
import { moveNowLedger } from "../moveNowLedger";
import { assertGlance } from "./glance";

test("Move now names the turn it cuts and where the session goes on", () => {
  const l = moveNowLedger({ dest: "Ashot Main Mac" }, tActive);
  assertGlance(l);
  expect(l.subject).toBe("This session to Ashot Main Mac");
  expect(l.rows[0]).toEqual({ k: "Running turn", v: "Interrupted now", tone: "warn" });
  expect([l.confirm, l.keep]).toEqual(["Interrupt and move", "Keep waiting"]);
});
