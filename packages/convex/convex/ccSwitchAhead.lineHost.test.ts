import { describe, expect, spyOn, test } from "bun:test";
import { withLineHostRefused } from "./lineHostAccounts.testkit";

// A copy of its own: the module warns once, and another file's tests may have used that up.
const { dropLineHostRefused, fleetHostFollowsSwitch, lineHostsRefuse }: typeof import("./ccSwitchAhead") = await import(`${import.meta.dir}/ccSwitchAhead.ts?lineHost`);

const line = { is_remote: true as const, line_slots: [{ origin: "o" }] };
const profiles = [{ name: "a", email: "a@example.com" }, { name: "b", email: "b@example.com" }, { name: "login" }];
const saved = { profiles: [{ name: "a", email: "a@example.com" }, { name: "b", email: "b@example.com" }] };
const set = (value: string | undefined) => {
  if (value === undefined) delete process.env.LINE_HOST_REFUSED_EMAILS;
  else process.env.LINE_HOST_REFUSED_EMAILS = value;
};
withLineHostRefused("none");

describe("LINE_HOST_REFUSED_EMAILS", () => {
  test("missing or unreadable: a line host keeps its account, other machines are untouched, one warning without the value", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const value of [undefined, "  ", "typo-without-address", "a@example.com, broken"]) {
        set(value);
        expect(lineHostsRefuse("a@example.com")).toBe(true);
        expect(dropLineHostRefused(profiles, line, "b@example.com").map((p) => p.name)).toEqual(["b"]);
        expect(dropLineHostRefused(profiles, { is_remote: true }, "b@example.com")).toBe(profiles);
        expect(fleetHostFollowsSwitch({ ...line, cc_accounts: saved }, { profile: "a" })).toBe(false);
        expect(fleetHostFollowsSwitch({ is_remote: true, cc_accounts: saved }, { profile: "a" })).toBe(true);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      const said = String(warn.mock.calls[0]);
      expect(said).toContain("LINE_HOST_REFUSED_EMAILS");
      expect(said).not.toContain("@");
    } finally {
      warn.mockRestore();
    }
  });

  test("a list refuses its addresses in any case and spacing, and nothing else", () => {
    set(" A@Example.com ,c@example.com");
    expect(["a@example.com", "C@example.com ", "b@example.com", undefined].map(lineHostsRefuse)).toEqual([true, true, false, false]);
    expect(dropLineHostRefused(profiles, line, "b@example.com").map((p) => p.name)).toEqual(["b", "login"]);
  });

  test("the word none refuses nothing", () => {
    set("None");
    expect(lineHostsRefuse("a@example.com")).toBe(false);
    expect(dropLineHostRefused(profiles, line, "b@example.com")).toEqual(profiles);
  });
});
