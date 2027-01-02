import { describe, expect, test } from "bun:test";
import { GH_LOGIN_COMMAND, LOOK_STALE_MS, ghWatchNow, watchFixHref, watchNeedsPerson, watchStopped } from "@codecast/shared/contracts/watchedPr";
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
    expect(watchStopped({ looked_at: now, problem: "signed_out" }, now)).toEqual({ kind: "problem", group: "card", words: "Polling stopped: gh is signed out or not installed", short: "gh signed out" });
  });
  test("a look older than the stale limit means the machine is off", () => {
    expect(watchStopped({ looked_at: now - LOOK_STALE_MS - 1 }, now)).toEqual({ kind: "off", group: "hover", words: "Not checked lately: the machine that reads it may be off", short: "machine off" });
    expect(watchStopped({ looked_at: now - LOOK_STALE_MS }, now)).toBeNull();
  });
  test("a pull request the App serves says nothing", () => {
    expect(watchStopped(undefined, now)).toBeNull();
  });
  test("where each stop is said: the card's mark only for what the person must mend, a rate limit and a machine that is off on hover, a missing pull request in the panel", () => {
    const group = (problem: any) => watchStopped({ looked_at: now, problem }, now)!.group;
    expect(group("signed_out")).toBe("card");
    expect(group("no_access")).toBe("card");
    expect(group("rate_limited")).toBe("hover");
    expect(group("not_found")).toBe("panel");
    expect(watchStopped({ looked_at: 1 }, now)!.group).toBe("hover");
  });
  test("only a signed out gh or no access needs the person", () => {
    expect(["signed_out", "no_access", "rate_limited", "not_found"].map((problem: any) => watchNeedsPerson({ looked_at: now, problem }, now))).toEqual([true, true, false, false]);
    expect(watchNeedsPerson({ looked_at: 1 })).toBe(false);
    expect(watchNeedsPerson(undefined)).toBe(false);
  });
  test("a problem nobody repeated for half an hour is a machine that is off: no mark, no need, and words that say so", () => {
    const old = { looked_at: now - 5_000, problem: "signed_out" as const, problem_at: now - LOOK_STALE_MS - 1 };
    expect(watchNeedsPerson(old, now)).toBe(false);
    expect(watchStopped(old, now)).toEqual({ kind: "off", group: "hover", words: "Not checked lately: the machine that reads it may be off", short: "machine off" });
    // Said again within the limit, it stands; a card written before problem_at existed is dated by its look.
    expect(watchNeedsPerson({ ...old, problem_at: now - LOOK_STALE_MS }, now)).toBe(true);
    expect(watchNeedsPerson({ looked_at: now - LOOK_STALE_MS - 1, problem: "no_access" }, now)).toBe(false);
  });
});

describe("what leads to the fix", () => {
  test("the machine's own row on the devices page, or the page itself when no machine is named", () => {
    expect(watchFixHref("laptop-1")).toBe("/settings/devices?machine=laptop-1");
    expect(watchFixHref("a b&c")).toBe("/settings/devices?machine=a%20b%26c");
    expect(watchFixHref(undefined)).toBe("/settings/devices");
  });
  test("a machine's report is its person's to act on only while it is fresh", () => {
    const gh = { problem: "signed_out" as const, at: 1_000_000 };
    expect(ghWatchNow(gh, 1_000_000 + LOOK_STALE_MS)).toBe(gh);
    expect(ghWatchNow(gh, 1_000_000 + LOOK_STALE_MS + 1)).toBeNull();
    expect(ghWatchNow(undefined, 1)).toBeNull();
    expect(GH_LOGIN_COMMAND).toBe("gh auth login");
  });
});
