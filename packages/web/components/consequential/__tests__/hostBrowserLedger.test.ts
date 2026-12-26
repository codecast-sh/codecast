import assert from "node:assert/strict";
import { test } from "bun:test";
import { hostBrowserLedger } from "../hostBrowserLedger";
import { assertGlance } from "./glance";

test("each wider position is reviewed at a glance, and every page warns", () => {
  const own = hostBrowserLedger({ machine: "Box 1", from: "off", to: "own_pages" });
  const every = hostBrowserLedger({ machine: "Box 1", from: "own_pages", to: "every_page" });
  for (const l of [own, every]) assertGlance(l);
  assert.deepEqual(own.shift, ["Off", "Its own pages"]);
  assert.equal(own.rows.some((r) => r.tone === "warn"), false);
  assert.equal(every.rows.find((r) => r.k === "Agents open")?.tone, "warn");
  assert.equal(every.keep, "Keep its own pages");
});
