import { describe, expect, test } from "bun:test";
import { OPEN_ACCESS, accessChange, hasManager, isExposed, isRestricted, normalizeAccess, roleIn, type SecretAccess } from "./secretAccess";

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
  test("a value written before the restriction is out until rotated", () => {
    const access = { ...payments, restricted_at: 100 };
    expect(isExposed({ access, status: "ready", value_updated_at: 50 })).toBe(true);
    expect(isExposed({ access, status: "ready", value_updated_at: 150 })).toBe(false);
    expect(isExposed({ access, status: "requested", value_updated_at: 50 })).toBe(false);
    expect(isExposed({ access: { ...OPEN_ACCESS, restricted_at: 100 }, status: "ready", value_updated_at: 50 })).toBe(false);
  });
});

test("normalizeAccess keeps one grant per subject, the highest, above the team's role", () => {
  const messy: SecretAccess = { team: "use", grants: [g({ user: "ana" }, "use"), g({ user: "ana" }, "manage"), g({ group: "pay" }, "use")] };
  expect(normalizeAccess(messy).grants).toEqual([g({ user: "ana" }, "manage")]);
});
