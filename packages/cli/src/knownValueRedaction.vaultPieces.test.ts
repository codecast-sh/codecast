import { describe, expect, test } from "bun:test";
import { buildMatcher, redactWithMatcher } from "./knownValueRedaction.js";
import { redactionValuesOf } from "@codecast/shared/contracts/secrets";

describe("Vault values the redactor once dropped", () => {
  // Generated, so no token-shaped literal sits in the repo.
  const b64 = (n: number, seed: number) => Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(i * 7 + seed * 13 + ((i * i) % 11)) % 64]).join("");
  const fromVault = (name: string, ...args: Parameters<typeof redactionValuesOf>) =>
    buildMatcher(redactionValuesOf(...args).map((value) => ({ value, name, vault: true as const })));

  test("a 14 KB kubeconfig: cat of the whole file and a grep of one line both come out redacted", () => {
    const token = b64(1200, 4);
    const keyData = b64(6000, 5);
    const content = ["apiVersion: v1", "users:", "- name: admin", "  user:", `    certificate-authority-data: ${b64(7000, 6)}`, `    token: ${token}`, `    client-key-data: ${keyData}`].join("\n");
    const m = fromVault("zz-kube", "file", { content });
    const cat = redactWithMatcher(content, m);
    for (const v of [token.slice(0, 40), keyData.slice(100, 140)]) expect(cat).not.toContain(v);
    expect(redactWithMatcher(`    token: ${token}`, m)).toBe("    token: [redacted:known:zz-kube]");
  });

  test("a table keeps its divider when a stored file holds the same one, and the file's secret beside it stays redacted", () => {
    const token = b64(40, 4);
    const m = fromVault("zz-doc", "file", { content: `| A | B | C | D | E |\n|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 |\n${token}\n` });
    const table = "| Option | V | W | X | Y |\n|---|---|---|---|---|\n| one | 1 | 2 | 3 | ";
    expect(redactWithMatcher(`${table}${token} |`, m)).toBe(`${table}[redacted:known:zz-doc] |`);
    // A first column aligned right without an outer pipe reads as a YAML pair whose value is a narrower table's divider.
    const open = fromVault("zz-doc", "file", { content: `A | B | C | D | E\n---: |---|---|---|---|\n1 | 2 | 3 | 4 | 5\n${token}\n` });
    const narrow = "| Option | V | W | X |\n|---|---|---|---|\n| one | 1 | 2 | ";
    expect(redactWithMatcher(`${narrow}${token} |`, open)).toBe(`${narrow}[redacted:known:zz-doc] |`);
  });

  test("a value of divider characters under a name of underscores or dashes stays redacted", () => {
    for (const [name, value] of [["__=", "*-_==:||**:_-:|="], ["--: ", "_-==:*__-==:_*-_=="]]) {
      const m = fromVault("zz-named", "file", { content: `OTHER=example1234\n${name}${value}\n` });
      expect(redactWithMatcher(value!, m)).toBe("[redacted:known:zz-named]");
    }
  });

  test("divider characters stay redacted as a mixed line of a file and as a long key", () => {
    const mixed = "*-_==:||**:_-:|=";
    expect(redactWithMatcher(mixed, fromVault("zz-line", "file", { content: `first line\n${mixed}\nlast line\n` }))).toBe("[redacted:known:zz-line]");
    const value = "_-*|:-".repeat(1500);
    expect(redactWithMatcher(value, fromVault("zz-long", "key", { value }))).not.toMatch(/[_*|:-]{64}/);
  });

  test("a table whose last heading is password keeps its divider; a .netrc password on the next line stays redacted", () => {
    const divider = "|---|---|---|---|";
    const table = `| Option | V | W | X |\n${divider}\n| one | 1 | 2 | 3 |`;
    expect(redactWithMatcher(table, fromVault("zz-doc", "file", { content: `A | B | C | password\n${divider}\nx | y | z | w\n` }))).toBe(table);
    const m = fromVault("zz-netrc", "file", { content: `machine a.dev\nlogin ana\npassword\n${divider}\n` });
    expect(redactWithMatcher(divider, m)).toBe("[redacted:known:zz-netrc]");
  });

  test("a YAML password of divider characters on the line after its name stays redacted", () => {
    const value = "_".repeat(16);
    const m = fromVault("zz-yaml", "file", { content: `username: ana\npassword: |-\n  ${value}\n` });
    expect(redactWithMatcher(value, m)).toBe("[redacted:known:zz-yaml]");
  });

  test("a key over 8192 characters is redacted printed whole and from any piece boundary on", () => {
    const value = b64(10_000, 7);
    const m = fromVault("zz-long", "key", { value });
    expect(redactWithMatcher(`KEY=${value}`, m)).not.toMatch(/[A-Za-z0-9+\/]{64}/);
    expect(redactWithMatcher(value.slice(640, 2000), m)).not.toContain(value.slice(704, 800));
  });

  test("one printed line of a multi-line key is redacted", () => {
    const [a, b] = [b64(30, 8), b64(30, 9)];
    const m = fromVault("zz-k", "key", { value: `${a}\n${b}` });
    expect(redactWithMatcher(`line 2: ${b}`, m)).toBe("line 2: [redacted:known:zz-k]");
  });
});
