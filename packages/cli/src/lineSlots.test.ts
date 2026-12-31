import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { LineSlotsReporter, readLineSlots } from "./lineSlots";

const origins: Record<string, string> = { "/home/ubuntu/acme-mobile": "git@github.com:Acme-AI/acme-mobile.git" };
const originOf = (root: string) => origins[root];
const originLater = async (root: string) => origins[root];

describe("line slots", () => {
  test("reads declared checkouts with a normalized origin", () => {
    expect(readLineSlots({ line: { checkouts: [{ root: "/home/ubuntu/acme-mobile/", runs: 10 }] } }, originOf))
      .toEqual([{ root: "/home/ubuntu/acme-mobile", origin: "github.com/acme-ai/acme-mobile", runs: 10 }]);
  });

  test("skips entries without a root or a run count; 0 runs stays in the pool with no room", () => {
    expect(readLineSlots({ line: { checkouts: [{ root: "", runs: 3 }, { root: "/x", runs: -1 }, { root: "/y", runs: Number.NaN }] } }, originOf)).toEqual([]);
    expect(readLineSlots({ line: { checkouts: [{ root: "/home/ubuntu/acme-mobile", runs: 0 }] } }, originOf))
      .toEqual([{ root: "/home/ubuntu/acme-mobile", origin: "github.com/acme-ai/acme-mobile", runs: 0 }]);
    expect(readLineSlots({}, originOf)).toEqual([]);
  });

  test("sends only on change, and [] once when the declaration goes", async () => {
    const r = new LineSlotsReporter();
    const cfg = { line: { checkouts: [{ root: "/home/ubuntu/acme-mobile", runs: 10 }] } };
    expect(await r.next({}, 0, originLater)).toBeUndefined();
    expect(await r.next(cfg, 1, originLater)).toHaveLength(1);
    expect(await r.next(cfg, 2, originLater)).toBeUndefined();
    expect(await r.next(cfg, 11 * 60_000, originLater)).toHaveLength(1);
    expect(await r.next({}, 11 * 60_000 + 1, originLater)).toEqual([]);
  });

  test("a checkout whose disk is full is offered with no runs until it has room, and the change is logged (2026-10-24)", async () => {
    const logs: string[] = [];
    const r = new LineSlotsReporter((m) => logs.push(m));
    const cfg = { line: { checkouts: [{ root: "/home/ubuntu/acme-mobile", runs: 10 }] } };
    let hold: string | null = null;
    expect((await r.next(cfg, 1, originLater, () => hold))?.[0]?.runs).toBe(10);
    hold = "disk 100% full";
    expect((await r.next(cfg, 2, originLater, () => hold))?.[0]?.runs).toBe(0);
    expect(await r.next(cfg, 3, originLater, () => hold)).toBeUndefined();
    hold = null;
    expect((await r.next(cfg, 4, originLater, () => hold))?.[0]?.runs).toBe(10);
    expect(logs).toEqual(["[LINE] /home/ubuntu/acme-mobile takes no line runs: disk 100% full", "[LINE] /home/ubuntu/acme-mobile takes line runs again: its disk has room"]);
  });

  test("the beat asks for all origins at once, keeps running meanwhile, and overlapping beats send one change once (ct-120144)", async () => {
    const r = new LineSlotsReporter();
    const cfg = { line: { checkouts: ["/a", "/b", "/c"].map((root) => ({ root, runs: 2 })) } };
    let open = () => {};
    const gate = new Promise<void>((go) => { open = go; });
    const asked: string[] = [];
    const slow = async (root: string) => { asked.push(root); await gate; return `git@github.com:acme${root}.git`; };
    const beats = [r.next(cfg, 1, slow), r.next(cfg, 2, slow)];
    expect(asked).toEqual(["/a", "/b", "/c", "/a", "/b", "/c"]);
    open();
    const [first, second] = await Promise.all(beats);
    expect(first?.map((s) => s.origin)).toEqual(["github.com/acme/a", "github.com/acme/b", "github.com/acme/c"]);
    expect(second).toBeUndefined();
  });

  test("nothing here starts a blocking process", () => {
    expect(fs.readFileSync(path.join(import.meta.dir, "lineSlots.ts"), "utf-8")).not.toMatch(/Sync\(/);
  });
});
