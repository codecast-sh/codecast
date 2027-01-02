import { describe, expect, test } from "bun:test";
import type { AccessSummary } from "@codecast/shared/contracts/secretAccess";
import { accessChip, accessText, formatAccess, lockedLine, onlyAccess, type TeamPerson, formatAdminsOnly, restrictedAccess } from "./access.js";

const PAYMENTS: AccessSummary = {
  team: "none",
  grants: [
    { to: { group: "g1" }, role: "manage", name: "Payments", people: 4 },
    { to: { user: "u2" }, role: "use", name: "Ana" },
  ],
};

describe("how access prints", () => {
  test("the chip is the first grant's name and +N for the rest", () => {
    expect(accessChip(PAYMENTS)).toBe("Payments +1");
    expect(accessChip({ team: "none", grants: [PAYMENTS.grants[1]!] })).toBe("Ana");
  });

  test("a secret everyone can use reads as that, whoever manages it", () => {
    expect(accessChip({ team: "use", grants: [{ to: { user: "u2" }, role: "manage", name: "Ana" }] })).toBe("everyone can use");
  });

  test("the access line names everyone in the team and each grant with its role, a group with its people count", () => {
    expect(accessText(PAYMENTS, "Acme")).toBe("everyone in Acme: no access; Payments (group, 4 people): can manage; Ana: can use");
    expect(accessText(undefined, "Acme")).toBe("everyone in Acme: can manage");
  });

  test("a locked secret's line says who has it, who manages it, and the one command that asks", () => {
    expect(lockedLine("prod-db", PAYMENTS)).toBe('prod-db is restricted to Payments and Ana (managed by Payments): if your task needs it, ask with cast vault request prod-db --why "<what for>"');
    expect(lockedLine("prod-db", { team: "use", grants: [] })).toContain("restricted to everyone in the team (can use) (managed by the team's admins)");
  });

  test("access prints the viewer's role and, for a locked secret, how to ask; changing it is the Vault page's", () => {
    const locked = formatAccess({ name: "prod-db", short_id: "sec-7", workspace: "team:t1", status: "locked", role: "none", access: PAYMENTS }, "Acme");
    for (const part of ["sec-7  prod-db  locked", "everyone in Acme", "No access", "Payments", "Can manage  group, 4 people", "Ana", "you", "cast vault request prod-db --why", "on the Vault page"]) expect(locked).toContain(part);
    const open = formatAccess({ name: "stripe", short_id: "sec-1", workspace: "team:t1", status: "ready" }, "Acme");
    expect(open).toContain("open to the team");
    expect(open).not.toContain("cast vault request");
    expect(open).toContain("cast vault restrict stripe");
    expect(formatAccess({ name: "mine", short_id: "sec-2", workspace: "user:u1", status: "ready" }, "personal")).toContain("only you can use it");
  });
});

describe("--only", () => {
  const people: TeamPerson[] = [
    { _id: "u1", name: "Sam Ray", handle: "sam", is_you: true },
    { _id: "u2", name: "Ana Diaz", handle: "ana" },
    { _id: "u3", name: "Raj", handle: null },
    { _id: "u4", name: "Raj", handle: "raj2" },
  ];

  test("names people by @handle, bare handle or name, once each, as use grants with the team at no access", () => {
    const res = onlyAccess("@ana, sam ,Ana Diaz,raj2", people, "Acme");
    expect(res).toEqual({
      access: { team: "none", grants: [{ to: { user: "u2" }, role: "use" }, { to: { user: "u1" }, role: "use" }, { to: { user: "u4" }, role: "use" }] },
      names: ["Ana Diaz", "you", "Raj"],
    });
  });

  test("refuses a word that names no one, an email, a name two people share, and nothing at all", () => {
    expect(onlyAccess("Payments", people, "Acme")).toEqual({ error: 'No one in Acme is "Payments": cast teams members lists them. A group is given access on the Vault page' });
    expect((onlyAccess("ana@acme.com", people, "Acme") as { error: string }).error).toContain("not email");
    expect((onlyAccess("raj", people, "Acme") as { error: string }).error).toContain('"raj" is 2 people in Acme');
    expect(onlyAccess(" , ", people, "Acme")).toHaveProperty("error");
  });
});

describe("restrict and admins-only", () => {
  const people: TeamPerson[] = [{ _id: "u1", name: "Sam Ray", handle: "sam", is_you: true }, { _id: "u2", name: "Ana Diaz", handle: "ana" }, { _id: "u3", name: "Raj", handle: "raj" }];
  const admins = { to: { admins: true }, role: "manage" };

  test("the admins always manage it; someone on both flags manages, once", () => {
    expect(restrictedAccess({}, people, "Acme")).toEqual({ access: { team: "none", grants: [admins] }, who: "the team's admins (can manage)" } as any);
    expect(restrictedAccess({ manage: "@ana", use: "@raj,@ana" }, people, "Acme")).toEqual({
      access: { team: "none", grants: [admins, { to: { user: "u2" }, role: "manage" }, { to: { user: "u3" }, role: "use" }] },
      who: "the team's admins (can manage), Ana Diaz (can manage), Raj (can use)",
    } as any);
  });

  test("a word that names no one is refused, naming the flag when it is empty", () => {
    expect((restrictedAccess({ manage: "nobody" }, people, "Acme") as { error: string }).error).toContain('No one in Acme is "nobody"');
    expect((restrictedAccess({ use: "" }, people, "Acme") as { error: string }).error).toContain("--use takes people");
  });

  test("the preview says what closes and who loses use; on, what is left", () => {
    const base = { on: false, closing: null, shared: [], open: 3, asked: 0, restricted: 1, everyone: 0, loses: ["Raj"], stored: true };
    const off = formatAdminsOnly(base, "Acme");
    for (const part of ["is off in Acme", "3 secrets", "1 secret", "Raj", "until it is rotated"]) expect(off).toContain(part);
    const stopped = formatAdminsOnly({ ...base, on: true, open: 2, closing: { left: 2, stopped: true } }, "Acme");
    for (const part of ["is on in Acme, and not finished", "still open to the team     2 secrets", "--yes to resume"]) expect(stopped).toContain(part);
    expect(formatAdminsOnly({ ...base, on: true, open: 0, shared: [{ short_id: "sec-3", name: "wifi" }] }, "Acme")).toContain("sec-3  wifi");
  });

  test("while it settles, the switch reads as it is and what the team can still use is counted", () => {
    const base = { on: false, shared: [], open: 3, asked: 0, restricted: 1, everyone: 2, loses: ["Raj"], stored: true };
    // Turned off mid-run: the closing row stays while what closed is settled.
    for (const stopped of [false, true]) {
      const off = formatAdminsOnly({ ...base, closing: { left: 0, stopped } }, "Acme");
      expect(off).toContain("Admins only is off in Acme");
      expect(off).toContain("closes to the admins       3 secrets");
      expect(off).toContain(stopped ? "Settings > Vault access" : "Still following up");
      expect(off).not.toContain("is on in");
    }
    const on = formatAdminsOnly({ ...base, on: true, open: 0, closing: { left: 0, stopped: false } }, "Acme");
    for (const part of ["is on in Acme, and not finished", "still open to the team     0 secrets", "stays usable by everyone   2 secrets"]) expect(on).toContain(part);
  });
});
