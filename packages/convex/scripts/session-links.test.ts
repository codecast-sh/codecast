import { describe, expect, test } from "bun:test";
import { idsIn, sweepLinks, type Run } from "./session-links";

/** The dry run of a step is the `look` query; everything else that takes a team and ids writes. */
const isLook = (fn: string) => fn === "sessionLinkSweep:look";
const id = (n: number) => `jx7${String(n).padStart(29, "0")}`;
function fake(on: string[], failAt = Infinity) {
  const calls: { fn: string; ids: string[]; step?: string }[] = [];
  const run: Run = (fn, a: any) => {
    if (fn === "sessionLinkSweep:find") {
      const at = Number(a.cursor ?? 0);
      return { ids: on.slice(at, at + 20), left_out: at ? [] : [{ id: id(777), result: "another_team" }], cursor: at + 20 < on.length ? String(at + 20) : null };
    }
    if (calls.length === failAt) throw new Error("boom");
    calls.push({ fn, ids: a.ids, ...(a.step ? { step: a.step } : {}) });
    return a.ids.map((i: string) => ({ id: i, result: isLook(fn) ? "would" : "done", at: 1 }));
  };
  return { run, calls };
}
const base = { user: "u", team: "t" };

describe("the session link runner", () => {
  test("a dry run calls no write, lists what it would change and prints no id", async () => {
    const f = fake(Array.from({ length: 60 }, (_, i) => id(i)));
    const kept: unknown[] = [], said: string[] = [];
    const total = await sweepLinks({ ...base, mode: "off", go: false }, f.run, () => {}, (r) => kept.push(...r), (l) => said.push(l), 0);
    expect(total).toEqual({ sessions: 60, left_out_another_team: 1, would: 60 });
    expect(f.calls.every((c) => isLook(c.fn) && c.step === "turnOff")).toBe(true);
    expect(kept.length).toBe(1 + 60);
    expect(said.join("\n")).not.toContain("jx7");
  });

  test("takes the named sessions first, only where a link is on, and every session once", async () => {
    const f = fake(Array.from({ length: 60 }, (_, i) => id(i)));
    await sweepLinks({ ...base, mode: "off", go: true, first: [id(50), id(999), id(3)] }, f.run, () => {}, () => {}, () => {}, 0);
    const order = f.calls.flatMap((c) => c.ids);
    expect(order.slice(0, 3)).toEqual([id(50), id(3), id(0)]);
    expect(order.length).toBe(60);
    expect(new Set(order).size).toBe(60);
  });

  test("the first failed batch ends the run, and what was done is kept", async () => {
    const f = fake(Array.from({ length: 60 }, (_, i) => id(i)), 1);
    const kept: unknown[] = [], sent: string[][] = [];
    const said: string[] = [];
    await expect(sweepLinks({ ...base, mode: "off", go: true }, f.run, (ids) => sent.push(ids), (r) => kept.push(...r), (l) => said.push(l), 0)).rejects.toThrow("boom");
    expect(said.at(-1)).toBe('stopped, up to here: {"sessions":60,"left_out_another_team":1,"done":25}');
    expect(kept.length).toBe(1 + 25);
    // The failed batch is on record too: its write may have gone through.
    expect(sent.map((b) => b.length)).toEqual([25, 25]);
  });

  test("private touches only the named sessions and looks for no others", async () => {
    const f = fake([id(1), id(2)]);
    await sweepLinks({ ...base, mode: "private", go: true, only: [id(7)] }, f.run, () => {}, () => {}, () => {}, 0);
    expect(f.calls).toEqual([{ fn: "sessionLinkSweep:look", ids: [id(7)], step: "makePrivate" }, { fn: "sessionLinkSweep:makePrivate", ids: [id(7)] }]);
  });

  test("a session a role holds is kept for the list, on a dry run too", async () => {
    const run: Run = (_fn, a: any) => a.ids.map((i: string) => ({ id: i, result: i === id(1) ? "held_by_role" : "would" }));
    const kept: { id: string }[] = [];
    const total = await sweepLinks({ ...base, mode: "private", go: false, only: [id(1), id(2)] }, run, () => {}, (r) => kept.push(...r), () => {}, 0);
    expect(total).toEqual({ sessions: 2, held_by_role: 1, would: 1 });
    expect(kept.map((r) => r.id)).toEqual([id(1), id(2)]);
  });

  test("private writes nothing while one named session has its own link on, even in a later batch", async () => {
    const writes: string[][] = [];
    const run: Run = (fn, a: any) => { if (!isLook(fn)) writes.push(a.ids); return a.ids.map((i: string) => ({ id: i, result: "would", link_on: i === id(40) })); };
    const only = Array.from({ length: 45 }, (_, i) => id(i));
    await expect(sweepLinks({ ...base, mode: "private", go: true, only }, run, () => {}, () => {}, () => {}, 0)).rejects.toThrow("1 of these sessions");
    expect(writes).toEqual([]);
  });

  describe("under", () => {
    // 1 and 2 are named. 1 has 10 and 11 under it, 10 has 12, 12 points back at 1; 2 has 20.
    const tree: Record<string, string[]> = { [id(1)]: [id(10), id(11)], [id(10)]: [id(12)], [id(12)]: [id(1)], [id(2)]: [id(20)] };
    const go = async (now: Record<string, string>, really: boolean) => {
      const wrote: string[] = [];
      const run: Run = (fn, a: any) => {
        // A session with more than one under it is read page by page.
        if (fn.endsWith(":under")) { const many = a.ids.filter((i: string) => (tree[i] ?? []).length > 1); return { ids: a.ids.filter((i: string) => !many.includes(i)).flatMap((i: string) => tree[i] ?? []), more: many }; }
        if (fn.endsWith(":underOne")) { const at = Number(a.cursor ?? 0), all = tree[a.id]; return { ids: all.slice(at, at + 1), cursor: at + 1 < all.length ? String(at + 1) : null }; }
        if (!isLook(fn)) wrote.push(...a.ids);
        return a.ids.map((i: string) => ({ id: i, result: now[i] ?? (isLook(fn) ? "would" : "done"), at: 1 }));
      };
      const total = await sweepLinks({ ...base, mode: "under", go: really, only: [id(1), id(2)] }, run, () => {}, () => {}, () => {}, 0);
      return { wrote, total };
    };

    test("goes down every level once, and never writes a named session", async () => {
      const { wrote } = await go({ [id(1)]: "already_private", [id(2)]: "already_private" }, true);
      expect(wrote.sort()).toEqual([id(10), id(11), id(12), id(20)].sort());
    });
    test("leaves what is under a named session that was not made private", async () => {
      const { wrote } = await go({ [id(1)]: "already_private", [id(2)]: "held_by_role" }, true);
      expect(wrote).not.toContain(id(20));
      expect((await go({ [id(1)]: "already_private" }, true)).wrote).not.toContain(id(20));
    });
    test("a dry run counts under the ones that would go private, and writes nothing", async () => {
      expect(await go({}, false)).toEqual({ wrote: [], total: { sessions: 4, would: 4 } });
    });
  });

  describe("what stays open is told of every session a run looks at", () => {
    const open = { link_on: true, links_on: 2, others_on: 1, by: ["p"] };
    const told = { own_link_still_on: 1, message_links_still_on: 2, other_peoples_message_links_still_on: 1 };
    const go = async (mode: "private" | "under", really: boolean, now: Record<string, object>) => {
      const kept: { rows: any[]; onlyOpen?: boolean }[] = [], said: string[] = [];
      const run: Run = (fn, a: any) => fn.endsWith(":under") ? { ids: a.ids.includes(id(1)) ? [id(2)] : [], more: [] }
        : a.ids.map((i: string) => ({ id: i, result: isLook(fn) ? "would" : "done", ...now[i] }));
      const total = await sweepLinks({ ...base, mode, go: really, only: [id(1)] }, run, () => {}, (rows, onlyOpen) => kept.push({ rows, onlyOpen }), (l) => said.push(l), 0).catch((e) => e.message as string);
      return { total, kept, said };
    };

    test("of the named sessions `under` goes down from, apart from those it is for", async () => {
      for (const really of [false, true]) {
        const { total, kept } = await go("under", really, { [id(1)]: { result: "already_private", ...open } });
        expect(total).toEqual({ sessions: 1, [really ? "done" : "would"]: 1, ...Object.fromEntries(Object.entries(told).map(([k, n]) => [`named_sessions_${k}`, n])), other_people: 1 });
        expect(kept[0]).toMatchObject({ onlyOpen: true, rows: [{ id: id(1) }] });
        expect(kept.slice(1).flatMap((k) => k.rows.map((r) => r.id))).toEqual([id(2)]);
      }
    });
    test("of a run that breaks off, wherever it does", async () => {
      // Seven named sessions, all with open links, one under each; the run breaks at call n. Every answer it got is counted and kept.
      const only = Array.from({ length: 7 }, (_, i) => id(i));
      for (const mode of ["private", "under"] as const) for (const really of [false, true]) for (const link_on of [false, true]) {
        for (let breakAt = 1, ended = false; !ended; breakAt++) {
          let calls = 0;
          const got = new Set<string>(), kept = new Set<string>(), said: string[] = [];
          const run: Run = (fn, a: any) => {
            if (++calls === breakAt) throw new Error("boom");
            if (fn.endsWith(":under")) return { ids: a.ids.filter((i: string) => only.includes(i)).map((i: string) => id(100 + only.indexOf(i))), more: [] };
            for (const i of a.ids) got.add(i);
            return a.ids.map((i: string) => ({ id: i, result: mode === "under" && only.includes(i) ? "already_private" : isLook(fn) ? "would" : "done", links_on: 1, link_on }));
          };
          const end = await sweepLinks({ ...base, mode, go: really, only }, run, () => {}, (rows) => rows.forEach((r: any) => kept.add(r.id)), (l) => said.push(l), 0).catch((e) => e.message as string);
          const refused = String(end).startsWith("nothing changed");
          const counts = JSON.parse(said.at(-1)!.replace(/^[^{]*/, ""));
          const counted = (counts.message_links_still_on ?? 0) + (counts.named_sessions_message_links_still_on ?? 0);
          expect(said.at(-1)).toMatch(end === "boom" || refused ? /^stopped, up to here/ : /^(finished|dry run)/);
          expect(counted).toBe(kept.size);
          expect(kept).toEqual(got);
          ended = end !== "boom";
        }
      }
    });
    test("of a run that refuses to start", async () => {
      const { total, kept, said } = await go("private", true, { [id(1)]: { result: "would", ...open } });
      expect(total).toContain("nothing changed, 1 of these sessions");
      expect(said.at(-1)).toBe(`stopped, up to here: ${JSON.stringify({ sessions: 1, message_links_still_on: 2, other_peoples_message_links_still_on: 1, own_link_still_on: 1, other_people: 1 })}`);
      expect(kept).toMatchObject([{ onlyOpen: true, rows: [{ id: id(1), link_on: true }] }]);
    });
  });

  test("message links that close and those that stay on are counted apart", async () => {
    const run: Run = (fn, a: any) => a.ids.map((i: string) => ({ id: i, ...(i === id(1) ? { links_on: 3 } : { links: 1 }), result: i === id(1) ? "already_private" : isLook(fn) ? "would" : "done" }));
    for (const go of [false, true]) {
      const kept: { id: string }[] = [];
      const total = await sweepLinks({ ...base, mode: "private", go, only: [id(1), id(2)] }, run, () => {}, (r) => kept.push(...r), () => {}, 0);
      expect(total).toMatchObject({ message_links: 1, message_links_still_on: 3 });
      expect(kept.map((r) => r.id)).toEqual([id(1), id(2)]);
    }
  });

  test("off with named sessions looks for no others", async () => {
    const f = fake([id(1), id(2), id(3)]);
    await sweepLinks({ ...base, mode: "off", go: true, only: [id(2)] }, f.run, () => {}, () => {}, () => {}, 0);
    expect(f.calls).toEqual([{ fn: "sessionLinkSweep:turnOff", ids: [id(2)] }]);
  });

  test("each step calls its own write and no other", async () => {
    for (const [mode, fn] of [["off", "turnOff"], ["messages", "turnOffMessages"], ["private", "makePrivate"], ["under", "makePrivate"]] as const) {
      const called: string[] = [];
      const run: Run = (name, a: any) => { called.push(name); if (name.endsWith(":under")) return { ids: a.ids[0] === id(1) ? [id(2)] : [], more: [] }; if (isLook(name)) return a.ids.map((i: string) => ({ id: i, result: "already_private" })); return a.ids ? a.ids.map((i: string) => ({ id: i, result: "done", at: 1 })) : { ids: [id(1)], left_out: [], cursor: null }; };
      await sweepLinks({ ...base, mode, go: true, only: mode === "private" || mode === "under" ? [id(1)] : undefined }, run, () => {}, () => {}, () => {}, 0);
      expect([...new Set(called.filter((c) => !c.includes(":find") && !c.endsWith(":under") && !isLook(c)))]).toEqual([`sessionLinkSweep:${fn}`]);
    }
  });

  test("reads full ids out of a listing", () => {
    expect(idsIn(`${id(4)} 2026-12-22\n- ${id(5)} private\njx7abc ${id(4)}`)).toEqual([id(4), id(5)]);
  });
});
