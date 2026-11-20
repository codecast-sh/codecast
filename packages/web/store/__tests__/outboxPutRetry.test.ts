import { describe, expect, it } from "bun:test";
import { retryOutboxPut } from "../outboxPutRetry";

describe("retryOutboxPut", () => {
  // The cache keeps a row's stamp on a retry (engine soak 138): it reads the
  // attempt number to tell the first put from the ones after it.
  it("numbers its attempts from 0 and retries a TimeoutError", async () => {
    const seen: number[] = [];
    const timeout = Object.assign(new Error("Transaction timed out"), { name: "TimeoutError" });
    const v = await retryOutboxPut(async (attempt) => {
      seen.push(attempt);
      if (attempt < 2) throw timeout;
      return "ok";
    });
    expect(v).toBe("ok");
    expect(seen).toEqual([0, 1, 2]);
  });
});
