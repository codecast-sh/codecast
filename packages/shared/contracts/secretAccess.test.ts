import { describe, expect, test } from "bun:test";
import { OPEN_ACCESS, accessChange, accessLabel, adminsOnlyAccess, inputOfSummary, hasManager, isExposed, isRestricted, normalizeAccess, roleIn, type SecretAccess } from "./secretAccess";

const g = (to: { group: string } | { user: string }, role: "use" | "manage") => ({ to, role, by: "u0", at: 1 }) as any;
const payments: SecretAccess = { team: "none", grants: [g({ group: "pay" }, "use"), g({ user: "ana" }, "manage")] };

describe("roleIn", () => {
  test("absent access is today's: everyone manages", () => {
    expect(roleIn(undefined, "bob", new Set())).toBe("manage");
    expect(isRestricted(undefined)).toBe(false);
  });
  test("the highest of team, own grant and group grants", () => {
    expect(roleIn(payments, "bob", new Set())).toBe("none");
    expect(roleIn(payments, "bob", new Set(["pay"]))).toBe("use");
    expect(roleIn(payments, "ana", new Set(["pay"]))).toBe("manage");
    expect(roleIn({ ...payments, team: "use" }, "bob", new Set())).toBe("use");
  });
});

describe("the admins grant", () => {
  const admins: SecretAccess = { team: "none", grants: [g({ admins: true } as any, "manage")] };
  test("opens to whoever is an admin, and to nobody who is not said to be one", () => {
    expect(roleIn(admins, "ana", new Set(), true)).toBe("manage");
    expect(roleIn(admins, "ana", new Set(), false)).toBe("none");
    expect(roleIn(admins, "ana", new Set())).toBe("none");
    expect(hasManager(admins, () => 0)).toBe(true);
    expect(isRestricted(admins)).toBe(true);
  });
  test("closing an open secret to it narrows, and it survives a round trip through what a client shows", () => {
    expect(accessChange(OPEN_ACCESS, admins).narrows).toBe(true);
    const shown = { team: "none" as const, grants: [{ to: { admins: true as const }, role: "manage" as const, name: "Team admins" }] };
    expect(inputOfSummary(shown)).toEqual(adminsOnlyAccess());
    expect(accessLabel(shown)).toBe("Team admins");
    expect(accessLabel({ ...shown, grants: [...shown.grants, { to: { user: "bob" }, role: "use", name: "Bob" }] })).toBe("Team admins +1");
  });
});

describe("accessChange", () => {
  test("adding a grant widens, removing one narrows, swapping does both", () => {
    expect(accessChange(OPEN_ACCESS, payments)).toEqual({ widens: true, narrows: true });
    expect(accessChange(payments, { ...payments, grants: [...payments.grants, g({ user: "bob" }, "use")] })).toEqual({ widens: true, narrows: false });
    expect(accessChange(payments, { ...payments, grants: payments.grants.slice(1) })).toEqual({ widens: false, narrows: true });
    expect(accessChange(payments, { ...payments })).toEqual({ widens: false, narrows: false });
  });
});

describe("hasManager", () => {
  test("a manage grant to an empty group manages nothing", () => {
    const viaGroup: SecretAccess = { team: "use", grants: [g({ group: "ops" }, "manage")] };
    expect(hasManager(viaGroup, () => 0)).toBe(false);
    expect(hasManager(viaGroup, () => 2)).toBe(true);
    expect(hasManager(payments, () => 0)).toBe(true);
  });
});

describe("isExposed", () => {
  test("the server's mark counts only while the secret stays restricted", () => {
    expect(isExposed({ access: payments, exposed_at: 100 })).toBe(true);
    expect(isExposed({ access: payments })).toBe(false);
    expect(isExposed({ access: OPEN_ACCESS, exposed_at: 100 })).toBe(false);
  });
});

test("normalizeAccess keeps one grant per subject, the highest, above the team's role", () => {
  const messy: SecretAccess = { team: "use", grants: [g({ user: "ana" }, "use"), g({ user: "ana" }, "manage"), g({ group: "pay" }, "use")] };
  expect(normalizeAccess(messy).grants).toEqual([g({ user: "ana" }, "manage")]);
});
