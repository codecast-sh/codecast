import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEDUPED_CREATE_ACTIONS } from "@codecast/shared/contracts/dispatchActions";
import { RECEIPT_OWNS_SERVER_WRITE } from "./dispatchReceipts";

// The web store tells the engine these creates are deduplicated on the server,
// so a re-sent one gets no args-parity copy after it. Each must really be: a
// command receipt, or a client_key the mutation answers with the existing row.
describe("DEDUPED_CREATE_ACTIONS", () => {
  const src = readFileSync(join(import.meta.dir, "dispatch.ts"), "utf8");
  const handler = (name: string) => {
    const start = src.indexOf(`\n  ${name}: async`);
    if (start < 0) return "";
    const next = src.slice(start + 1).search(/\n  [A-Za-z]+: async/);
    return src.slice(start, next < 0 ? undefined : start + 1 + next);
  };
  for (const action of DEDUPED_CREATE_ACTIONS) {
    it(`${action} dedupes on the server`, () => {
      const body = handler(action);
      const deduped = RECEIPT_OWNS_SERVER_WRITE.has(action) || body.includes("runReceiptBackedCreate") || /client_key: opts\.client_key/.test(body);
      expect(deduped).toBe(true);
    });
  }
  it("tasks.webCreate answers a repeated client_key with the existing row", () => {
    const tasks = readFileSync(join(import.meta.dir, "tasks.ts"), "utf8");
    const start = tasks.indexOf("export const webCreate");
    expect(tasks.slice(start, start + 2000)).toMatch(/by_client_key[\s\S]*if \(existing\) return/);
  });
});
