import assert from "node:assert/strict";
import { test } from "bun:test";
import { hostBrowserLedger } from "../hostBrowserLedger";
import { assertGlance } from "./glance";

test("each wider position is reviewed at a glance, and every page warns", () => {
  const own = hostBrowserLedger({ machine: "Box 1", from: "off", to: "own_pages" });
  const every = hostBrowserLedger({ machine: "Box 1", from: "own_pages", to: "every_page" });
  const bot = hostBrowserLedger({ machine: "Box 1", from: "off", to: "own_pages", bot: true });
  for (const l of [own, every, bot]) assertGlance(l);
  assert.deepEqual(own.shift, ["Off", "Its own pages"]);
  // Its own pages include a test copy of codecast, which signs itself in on real data.
  const copies = (l: typeof own) => l.rows.find((r) => r.k === "Test copies");
  for (const l of [own, every]) assert.deepEqual(copies(l), { k: "Test copies", v: "Signed in as you, real data", tone: "warn" });
  assert.deepEqual(copies(bot), { k: "Test copies", v: "The bot's login, real data", tone: "warn" });
  assert.equal(own.rows.find((r) => r.k === "Agents open")?.tone, undefined);
  assert.equal(every.rows.find((r) => r.k === "Agents open")?.tone, "warn");
  assert.equal(every.keep, "Keep its own pages");
});
