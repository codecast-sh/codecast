// ct-108886: hiring the Head of People when none of the person's machines is
// reporting. The confirm sheet promised "1 session now" on their machine, the
// person pressed "Hire and start", and nothing started or said why. The sheet
// must not promise a session it cannot start: with no machine online it says
// the agent waits for a machine, and with one online it keeps its promise.
// Run: bun test components/consequential/__tests__/hireHeadOffline.test.ts
import assert from "node:assert/strict";
import { test } from "bun:test";
import { hireHeadLedger, ledgerLines } from "../roleOnline";

const sheet = (machinesOnline: number) =>
  ledgerLines(hireHeadLedger({ workspace: "Acme", host: "Sam", seats: null, machinesOnline } as Parameters<typeof hireHeadLedger>[0])).join("\n");

test("with no machine online, the hire sheet does not promise a session now", () => {
  const text = sheet(0);
  assert.doesNotMatch(text, /\b1 session now\b/, `promised a session no machine can start:\n${text}`);
});

test("with no machine online, the hire sheet says the agent waits for a machine", () => {
  const text = sheet(0);
  assert.match(text, /machine/i, `no word on the machine it needs:\n${text}`);
  assert.match(text, /wait|connect|offline|not online|none online|no machine/i, `does not say it waits for a machine:\n${text}`);
});

test("with a machine online, the hire sheet still promises the session now", () => {
  assert.match(sheet(1), /\b1 session now\b/);
});
