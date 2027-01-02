// A line queued by the server in plain words reads as the person's unless its id
// is a known one, so each scheduler send either wraps its words or is listed.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isAutomaticWakeId } from "@codecast/shared/contracts";

test("the senders of plain words queue under ids the readers know", () => {
  for (const file of ["lib/waitSetters.ts", "lib/waitingOn.ts", "lib/personWait.ts", "lib/changeApprovalCards.ts"]) {
    const ids = [...readFileSync(join(import.meta.dir, "..", file), "utf8").matchAll(/client_id: `([^`]+)`/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect([file, id, isAutomaticWakeId(id)]).toEqual([file, id, true]);
  }
});
