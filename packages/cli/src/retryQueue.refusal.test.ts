import { describe, expect, it } from "bun:test";
import { isSessionRefusal } from "./retryQueue.js";

describe("isSessionRefusal", () => {
  it("treats an expired temporary session as refused for good, so its messages are dropped and not retried for the whole grace day", () => {
    expect(isSessionRefusal("[Request ID: 1] Server Error Uncaught Error: Session expired")).toBe(true);
  });

  it("keeps the older refusals and still retries what is not one", () => {
    expect(isSessionRefusal("Session moved to another account")).toBe(true);
    expect(isSessionRefusal("Session deleted by its owner")).toBe(true);
    expect(isSessionRefusal("Server Error: timed out")).toBe(false);
  });
});
