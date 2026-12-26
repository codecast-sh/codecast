import { describe, expect, test } from "bun:test";
import { prStatusSig, withShepherdOthers } from "../prStatusOthers";
import type { LinkedPr } from "../sessionPullRequests";

const other = (n: number, state = "open", title?: string) => ({ pr_id: `p${n}`, repository: "acme/web", number: n, state, ...(title ? { title } : {}) });
const linked = (n: number): LinkedPr => ({ id: `p${n}`, repository: "acme/web", number: n, state: "open", ci: null, tier: "observed" });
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

describe("the chips beside the primary pull request", () => {
  test("no others: the linked list itself", () => {
    const l = [linked(5)];
    expect(withShepherdOthers(status(), l)).toBe(l);
    expect(withShepherdOthers(null, l)).toBe(l);
  });
  test("others first in the server's order, then linked ones, nothing twice, never the primary", () => {
    const out = withShepherdOthers(status([other(3), other(2)]), [linked(2), linked(1), linked(9)]);
    expect(out.map((p) => p.number)).toEqual([3, 2, 9]);
    expect(out[0]).toMatchObject({ id: "p3", tier: "committed", ci: null, state: "open" });
  });
  test("a card with no chip of its own for the primary keeps it among the linked", () => {
    const out = withShepherdOthers(status([other(2)]), [linked(1)], true);
    expect(out.map((p) => p.number)).toEqual([2, 1]);
  });
  test("a state the chip does not know draws as open", () => {
    expect(withShepherdOthers(status([other(2, "weird")]), [])[0].state).toBe("open");
    expect(withShepherdOthers(status([other(2, "draft")]), [])[0].state).toBe("draft");
  });
});

describe("a pull request the person's own machine watches", () => {
  test("its signature moves when polling stops or the machine looks again, so the chip can say so", () => {
    const base = prStatusSig({ ...status(), watch: { looked_at: 1000 } });
    expect(prStatusSig({ ...status(), watch: { looked_at: 1000 } })).toBe(base);
    expect(prStatusSig({ ...status(), watch: { looked_at: 2000 } })).not.toBe(base);
    expect(prStatusSig({ ...status(), watch: { looked_at: 1000, problem: "signed_out" } })).not.toBe(base);
    expect(prStatusSig(status())).toBe("1:open");
  });
  test("an other that is watched stays watched as a chip", () => {
    const out = withShepherdOthers(status([{ ...other(2), watch: { looked_at: 5, problem: "no_access" as const } }]), []);
    expect(out[0].watch).toEqual({ looked_at: 5, problem: "no_access" });
    expect(withShepherdOthers(status([other(3)]), [])[0].watch).toBeUndefined();
  });
});
