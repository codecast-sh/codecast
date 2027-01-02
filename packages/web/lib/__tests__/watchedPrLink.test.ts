import { describe, expect, test } from "bun:test";
import { LOOK_STALE_MS, watchStopped } from "@codecast/shared/contracts/watchedPr";
import { appPrId, prLink } from "../watchedPrLink";

describe("where a pull request chip goes", () => {
  test("one the App serves has its codecast page", () => {
    expect(prLink({ repository: "acme/widgets", number: 7 })).toEqual({ href: "/pr/acme/widgets/7", external: false });
  });
  test("a watched one has GitHub, and never a codecast page", () => {
    expect(prLink({ repository: "acme/widgets", number: 7, watch: { looked_at: 1 } })).toEqual({ href: "https://github.com/acme/widgets/pull/7", external: true });
  });
  test("a watched one has no id a pull request query may be asked for", () => {
    expect(appPrId({ pr_id: "p1" })).toBe("p1");
    expect(appPrId({ pr_id: "w1", watch: { looked_at: 1 } })).toBeUndefined();
    expect(appPrId(null)).toBeUndefined();
  });
});

describe("when watching has stopped", () => {
  const now = 10_000_000;
  test("a problem is said at once, and wins over a recent look", () => {
    expect(watchStopped({ looked_at: now, problem: "signed_out" }, now)).toEqual({ kind: "problem", words: "Polling stopped: gh is signed out or not installed" });
  });
  test("a look older than the stale limit means the machine is off", () => {
    expect(watchStopped({ looked_at: now - LOOK_STALE_MS - 1 }, now)).toEqual({ kind: "off", words: "Not checked lately: the machine that reads it may be off" });
    expect(watchStopped({ looked_at: now - LOOK_STALE_MS }, now)).toBeNull();
  });
  test("a pull request the App serves says nothing", () => {
    expect(watchStopped(undefined, now)).toBeNull();
  });
});
