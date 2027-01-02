import { describe, expect, test } from "bun:test";
import { prStatusSig, shepherdLines } from "../prStatusOthers";

const other = (n: number, state = "open", title?: string) => ({ pr_id: `p${n}`, repository: "acme/web", number: n, state, ...(title ? { title } : {}) });
const status = (others?: ReturnType<typeof other>[]) => ({ pr_id: "p1", number: 1, state: "open", ...(others ? { others } : {}) });

describe("the signature of a session's pull request status", () => {
  test("without others it is what it always was", () => {
    expect(prStatusSig(status())).toBe("1:open");
  });
  test("others change it, and so does one's state or title, but not an unchanged copy", () => {
    const a = prStatusSig(status([other(2), other(3)]));
    expect(prStatusSig(status([other(2), other(3)]))).toBe(a);
    expect(prStatusSig(status([other(2), other(3, "draft")]))).not.toBe(a);
    expect(prStatusSig(status([other(2), other(3, "open", "renamed")]))).not.toBe(a);
    expect(prStatusSig(status([other(3), other(2)]))).not.toBe(a);
    expect(prStatusSig(status([other(2)]))).not.toBe(a);
  });
});

describe("a session's shepherded pull requests as the card reads them", () => {
  test("no status: none", () => {
    expect(shepherdLines(null)).toEqual([]);
  });
  test("the primary first, then the others in the server's order, each with the shepherd's own word", () => {
    const out = shepherdLines(status([other(3, "ci_red"), other(2, "draft")]));
    expect(out.map((p) => p.number)).toEqual([1, 3, 2]);
    expect(out[1]).toMatchObject({ id: "p3", tier: "committed", ci: null, state: "open", face: "ci_red" });
    expect(out[2]).toMatchObject({ state: "draft", face: "draft" });
  });
  test("a word the chip does not know is plain open in its life, and kept as its word", () => {
    expect(shepherdLines(status([other(2, "weird")]))[1]).toMatchObject({ state: "open", face: "weird" });
  });
  test("a flip of an other's finer state wakes the card's signature, though its coarse life stays open", () => {
    expect(prStatusSig(status([other(2, "ci_pending")]))).not.toBe(prStatusSig(status([other(2, "ci_red")])));
  });
});

describe("a pull request the person's own machine watches", () => {
  test("its signature moves when polling stops or the machine looks again, so the chip can say so", () => {
    const base = prStatusSig({ ...status(), watch: { looked_at: 1000 } });
    expect(prStatusSig({ ...status(), watch: { looked_at: 1000 } })).toBe(base);
    expect(prStatusSig({ ...status(), watch: { looked_at: 2000 } })).not.toBe(base);
    expect(prStatusSig({ ...status(), watch: { looked_at: 1000, problem: "signed_out" } })).not.toBe(base);
    expect(prStatusSig({ ...status(), watch: { looked_at: 1000, problem: "signed_out", device_id: "laptop" } })).not.toBe(prStatusSig({ ...status(), watch: { looked_at: 1000, problem: "signed_out" } }));
    expect(prStatusSig(status())).toBe("1:open");
  });
  test("an other that is watched stays watched as a chip", () => {
    const out = shepherdLines(status([{ ...other(2), watch: { looked_at: 5, problem: "no_access" as const } }]));
    expect(out.find((l) => l.number === 2)!.watch).toEqual({ looked_at: 5, problem: "no_access" });
    expect(shepherdLines(status([other(3)])).find((l) => l.number === 3)!.watch).toBeUndefined();
  });
});
