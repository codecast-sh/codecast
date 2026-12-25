import { expect, test } from "bun:test";
import { vaultCard } from "./vaultMessages";
import type { SecretMeta } from "./secrets";

const row = { name: "staging", short_id: "sec-41", status: "ready", kind: "login" } as SecretMeta;

test("a Vault card resolves exactly one ID even with matching names", () => {
  const other = { ...row, short_id: "sec-42" };
  expect(vaultCard([row, other], true, " SEC-42\n")).toEqual({ row: other, status: null });
  for (const code of ["staging", "sec-41\nsec-42", "sec-41 password", "sec-4"]) {
    expect(vaultCard([row], true, code).row).toBeUndefined();
  }
});

test("only a usable, ready value gets reveal controls", () => {
  expect(vaultCard([], false, "sec-41").status).toBe("Loading…");
  expect(vaultCard([], true, "sec-41").status).toBe("Unavailable");
  expect(vaultCard([{ ...row, locked: true }], true, "sec-41").status).toBe("Access required");
  expect(vaultCard([{ ...row, status: "requested" }], true, "sec-41").status).toBe("Waiting for a value");
  expect(vaultCard([{ ...row, kind: "signin" }], true, "sec-41").status).toBe("Saved browser sign-in");
});
