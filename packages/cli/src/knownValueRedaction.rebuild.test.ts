import { describe, expect, test } from "bun:test";
import { buildMatcher, redactWithMatcher } from "./knownValueRedaction.js";

describe("a matcher built on top of the last one", () => {
  test("a build on top of the last one keeps the encoded forms it had and redacts as a build from nothing does", () => {
    const [a, b, gone] = ["zq7Kp2Lm9Xw4", "with \"quote\" 8812", "leaving-Vx81kd02"];
    const vault = (value: string, name: string) => ({ value, name, vault: true as const });
    const first = buildMatcher([vault(a, "zz-a"), vault(b, "zz-b"), vault(gone, "zz-gone")]);
    const next = [vault(a, "zz-renamed"), vault(b, "zz-b"), vault("added-Qm44xx19z", "zz-new")];
    const second = buildMatcher(next, first);
    expect(second.forms.get(a)).toBe(first.forms.get(a)!);
    expect([...second.forms.keys()]).not.toContain(gone);
    const text = [a, b, gone, "added-Qm44xx19z"].flatMap((v) => [v, JSON.stringify(v), Buffer.from(`u:${v}`).toString("base64"), encodeURIComponent(v)]).join(" | ");
    expect(redactWithMatcher(text, second)).toBe(redactWithMatcher(text, buildMatcher(next)));
    expect(redactWithMatcher(`${a} ${gone}`, second)).toBe(`[redacted:known:zz-renamed] ${gone}`);
  });

  test("a value held outside the Vault gets its encoded forms once the Vault holds it too", () => {
    const value = "zq7Kp2Lm9Xw4";
    const encoded = Buffer.from(value).toString("base64");
    const env = buildMatcher([{ value, name: "key" }]);
    expect(redactWithMatcher(encoded, buildMatcher([{ value, name: "key", vault: true }], env))).toBe("[redacted:known:key]");
    const vault = buildMatcher([{ value, name: "key", vault: true }]);
    expect(redactWithMatcher(encoded, buildMatcher([{ value, name: "key" }], vault))).toBe(encoded);
  });

  test("a large Vault does not search every marker for every form of every value", () => {
    const values = Array.from({ length: 2_000 }, (_, i) => ({ value: `${(i * 7919 + 100_000).toString(36)}~Kq${i}%Zx9`, name: `made-up-${i % 200}`, vault: true as const }));
    const includes = String.prototype.includes;
    let searches = 0;
    String.prototype.includes = function (this: string, ...args: [string, number?]) {
      if (this.length > 4_000) searches++;
      return includes.apply(this, args);
    };
    try {
      expect(buildMatcher(values).size).toBe(2_000);
    } finally {
      String.prototype.includes = includes;
    }
    expect(searches).toBeLessThan(200);
  });
});
