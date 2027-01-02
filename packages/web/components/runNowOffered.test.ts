import { describe, expect, it } from "bun:test";
import { runNowOffered } from "./triggerTasks";

// The phone's long-press menu, its trigger screen and its delivery-failed rail ask it.
describe("runNowOffered", () => {
  const lease = { lease_holder: "dev-a", lease_expires_at: Date.now() + 240_000 };
  it("is withheld while the trigger is running: a press would start a second run beside the first", () => {
    expect(runNowOffered({ status: "running", ...lease } as any)).toBe(false);
  });
  it("is offered on a paused trigger, also while its run goes on: there it puts the trigger back to running and starts nothing", () => {
    expect(runNowOffered({ status: "paused" })).toBe(true);
    expect(runNowOffered({ status: "paused", ...lease } as any)).toBe(true);
  });
  it("is offered on a scheduled one", () => {
    expect(runNowOffered({ status: "scheduled" })).toBe(true);
  });
});
