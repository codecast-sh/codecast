import { describe, expect, test } from "bun:test";
import { artifactView, type VerbContext } from "./spec";
import { foldOps, toElement, type ArtifactElement, type ElementState } from "./core";
import { boardSpec, describeBoard } from "./board";
import { cloneOps, parseCruxMap } from "./boardLayout";
import { elementBox, contains, type Box } from "./boardGeometry";

const TREE = `Rewrite the billing service this quarter, or keep patching it?
  Is the outage rate rising?
    Yes: three outages since June, each longer @dana
    No: one root cause, already fixed @lee @ravi
  ★ Can we staff a rewrite and on-call at once?
    Yes: two engineers free after the audit @dana
    No: on-call already takes a full person @lee @ravi
Agreed:
  Billing can't page anyone twice a week @dana @lee @ravi
Settle:
  Count last quarter's pages before Friday @ravi
  ct-1234
  Open: would a page count settle whether outages are rising?
`;

const board = (els: ArtifactElement[]) => artifactView("board", "Huddle", els);

/** Apply a verb's ops, keeping who wrote each element (`by`), as the server does. */
function run(view: ReturnType<typeof board>, verb: string, args: string[], stdin?: string, ctx: VerbContext = { agent: true }) {
  const res = boardSpec.verbs![verb].run(view, args, stdin, ctx);
  const state = new Map<string, ElementState>();
  const by = new Map(view.elements.map((e) => [e.key, e.by]));
  for (const e of view.elements) state.set(e.key, { kind: e.kind, fields: Object.fromEntries(Object.entries(e).filter(([f]) => !["key", "kind", "rev", "by", "at"].includes(f))) as any });
  foldOps(state, res.ops);
  const next = [...state].filter(([, s]) => !s.deleted).map(([k, s]) => toElement(k, s, { by: by.get(k) ?? "s:scribe" }));
  return { res, view: board(next) };
}

const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("parseCruxMap", () => {
  test("reads the question, cruxes, sides with faces, and both sections", () => {
    const m = parseCruxMap(TREE);
    expect(m.root).toBe("Rewrite the billing service this quarter, or keep patching it?");
    expect(m.cruxes.map((c) => [c.text, c.named])).toEqual([
      ["Is the outage rate rising?", false],
      ["★ Can we staff a rewrite and on-call at once?", true],
    ]);
    expect(m.cruxes[0].sides).toEqual([
      { text: "Yes: three outages since June, each longer", who: ["dana"] },
      { text: "No: one root cause, already fixed", who: ["lee", "ravi"] },
    ]);
    expect(m.agreed[0].who).toEqual(["dana", "lee", "ravi"]);
    // Proposals carry no faces; the Open line reads last.
    expect(m.settle).toEqual(["Count last quarter's pages before Friday", "ct-1234", "Open: would a page count settle whether outages are rising?"]);
  });

  test("an @ inside the words is not a face", () => {
    expect(parseCruxMap("Q?\n  C?\n    email me @ noon, says @dana\n    no").cruxes[0].sides[0]).toEqual({ text: "email me @ noon, says", who: ["dana"] });
  });

  test("section headers read at any indent, and a uniformly indented tree reads as if it were not", () => {
    const m = parseCruxMap("    Q?\n      C?\n        a\n        b\n      Agreed:\n        yes @x\n      Settle:\n        Open: what?");
    expect(m.root).toBe("Q?");
    expect(m.cruxes.map((c) => c.text)).toEqual(["C?"]);
    expect(m.agreed).toEqual([{ text: "yes", who: ["x"] }]);
    expect(m.settle).toEqual(["Open: what?"]);
  });

  test("errors say what to change", () => {
    expect(() => parseCruxMap("")).toThrow(/no question/);
    expect(() => parseCruxMap("Q?")).toThrow(/no cruxes/);
    expect(() => parseCruxMap("Q?\n  C?\n    only one side")).toThrow(/at least two sides/);
    expect(() => parseCruxMap("Q?\n  C?\n    a\n    b\nAnother?")).toThrow(/one question per map/);
    const five = Array.from({ length: 5 }, (_, i) => `  C${i}?\n    a\n    b`).join("\n");
    expect(() => parseCruxMap(`Q?\n${five}`)).toThrow(/at most 4/);
    expect(() => parseCruxMap("Q?\n  C?\n    a\n    b\nAgreed:\n  1\n  2\n  3\n  4")).toThrow(/at most 3/);
    expect(() => parseCruxMap("Q?\n  C?\n    a\n    b\nSettle:\n  1\n  2\n  3\n  4\n  5")).toThrow(/at most 4 ways/);
  });
});

describe("map verb", () => {
  const drawn = () => run(board([]), "map", ["--title", "Billing", "--at", "0,0"], TREE);

  test("draws one map frame holding everything, tagged for redraw", () => {
    const { res, view } = drawn();
    expect(res.status).toContain("laid out a crux map: 2 cruxes, 4 sides, 9 faces");
    const frame = view.elements.find((e) => e.kind === "frame")!;
    expect(frame).toMatchObject({ layout: "map", title: "Billing" });
    const rest = view.elements.filter((e) => e.key !== frame.key);
    for (const e of rest) expect(e.map).toBe(frame.key);
    for (const e of rest.filter((e) => e.kind !== "connector")) expect(contains(elementBox(frame), elementBox(e))).toBe(true);
    expect(rest.filter((e) => e.kind === "card").map((e) => e.ref)).toEqual(["ct-1234"]);
    expect(rest.find((e) => e.text === "Open: would a page count settle whether outages are rising?")?.color).toBe("violet");
    expect(rest.find((e) => e.text === "Count last quarter's pages before Friday")?.color).toBe("blue");
    expect(rest.find((e) => e.text === "Billing can't page anyone twice a week")?.color).toBe("green");
    expect(rest.find((e) => e.kind === "shape" && e.color === "orange")?.text).toStartWith("★");
    // root → 2 cruxes, each crux → 2 sides
    expect(rest.filter((e) => e.kind === "connector")).toHaveLength(6);
  });

  test("nothing overlaps but a face on its own sticky's bottom edge", () => {
    const { view } = drawn();
    const solid = view.elements.filter((e) => !["frame", "connector", "stamp"].includes(e.kind));
    for (let i = 0; i < solid.length; i++) for (let j = i + 1; j < solid.length; j++) expect(overlap(elementBox(solid[i]), elementBox(solid[j]))).toBe(false);
    for (const s of view.elements.filter((e) => e.kind === "stamp")) {
      const b = elementBox(s);
      const under = solid.filter((o) => overlap(b, elementBox(o)));
      expect(under).toHaveLength(1);
      const host = elementBox(under[0]);
      expect(b.y + b.h / 2).toBe(host.y + host.h);
    }
  });

  test("faces sit on the side their handles were written on", () => {
    const { view } = drawn();
    const onSticky = (text: string) => {
      const s = elementBox(view.elements.find((e) => e.text === text)!);
      return view.elements.filter((e) => e.kind === "stamp" && overlap(elementBox(e), s)).map((e) => e.who).sort();
    };
    expect(onSticky("Yes: two engineers free after the audit")).toEqual(["dana"]);
    expect(onSticky("No: on-call already takes a full person")).toEqual(["lee", "ravi"]);
    expect(onSticky("Count last quarter's pages before Friday")).toEqual([]);
  });

  test("--in redraws on the same keys: a person's rewrite stays, beside the map, and their arrow stays attached", () => {
    const first = drawn().view;
    const frame = first.elements.find((e) => e.kind === "frame")!;
    const side = first.elements.find((e) => e.text === "Yes: two engineers free after the audit")!;
    const crux = first.elements.find((e) => e.kind === "shape" && e.color === "orange")!;
    // A person rewords one side, adds their own note inside the frame and points an arrow from it at a crux.
    const touched = board([
      ...first.elements.filter((e) => e.key !== side.key),
      { ...side, text: "Yes: the audit ends in May", by: "u:dana" },
      { key: "el_mine", kind: "sticky", rev: 1, by: "u:lee", x: Number(frame.x) + 50, y: Number(frame.y) + Number(frame.h) - 200, w: 200, h: 160, text: "mine" } as ArtifactElement,
      { key: "el_arrow", kind: "connector", rev: 1, by: "u:lee", from: "el_mine", to: crux.key } as ArtifactElement,
    ]);
    const { res, view } = run(touched, "map", ["--in", frame.key], TREE.replace("each longer @dana", "each longer @dana @ravi"));
    expect(res.status).toContain("redrew a crux map");
    expect(res.status).toContain(`kept 1 piece a person rewrote, beside the map: ${side.key} "Yes: the audit ends in May"`);
    expect(view.elements.filter((e) => e.kind === "frame")).toHaveLength(1);
    expect(view.get(frame.key)).toMatchObject({ x: frame.x, y: frame.y, layout: "map", title: "Billing" });
    // The person's rewrite stays where it is, and the side the tree still says is drawn clear of it.
    expect(view.get(side.key)?.text).toBe("Yes: the audit ends in May");
    const redrawn = view.elements.find((e) => e.text === "Yes: two engineers free after the audit")!;
    expect(overlap(elementBox(redrawn), elementBox(view.get(side.key)!))).toBe(false);
    // Same keys: the person's arrow still lands on the crux.
    expect(view.get(crux.key)?.slot).toBe(crux.slot);
    expect(view.get("el_arrow")?.to).toBe(crux.key);
    expect(view.elements.filter((e) => e.text === "Is the outage rate rising?")).toHaveLength(1);
    expect(contains(elementBox(view.get(frame.key)!), elementBox(view.get("el_mine")!))).toBe(true);
    expect(view.elements.filter((e) => e.kind === "stamp" && e.who === "ravi")).toHaveLength(4);
  });

  test("a smaller redraw keeps a person's sticky inside the frame", () => {
    const first = drawn().view;
    const frame = first.elements.find((e) => e.kind === "frame")!;
    const far = { key: "el_far", kind: "sticky", rev: 1, by: "u:lee", x: Number(frame.x) + Number(frame.w) - 260, y: Number(frame.y) + 200, w: 200, h: 160, text: "mine" } as ArtifactElement;
    const small = "Q?\n  C?\n    a @dana\n    b @ravi";
    const { view } = run(board([...first.elements, far]), "map", ["--in", frame.key], small);
    expect(contains(elementBox(view.get(frame.key)!), elementBox(view.get("el_far")!))).toBe(true);
    // What the bigger tree drew and the smaller one doesn't is gone.
    expect(view.elements.filter((e) => e.map === frame.key && e.kind === "sticky")).toHaveLength(2);
  });

  test("many faces widen their sticky instead of spilling onto the next", () => {
    const five = "Q?\n  C?\n    a @a1 @a2 @a3 @a4 @a5 @a6\n    b @b1";
    const { view } = run(board([]), "map", ["--at", "0,0"], five);
    const solid = view.elements.filter((e) => e.kind === "sticky");
    for (const st of view.elements.filter((e) => e.kind === "stamp")) {
      expect(solid.filter((o) => overlap(elementBox(st), elementBox(o)))).toHaveLength(1);
    }
    expect(overlap(elementBox(solid[0]), elementBox(solid[1]))).toBe(false);
  });

  describe("redraws find old pieces by what they said, not where they were", () => {
    const base = "Q?\n  C1?\n    Side A @dana\n    Side B @lee";
    const start = () => {
      const { view } = run(board([]), "map", ["--at", "0,0"], base);
      const frame = view.elements.find((e) => e.kind === "frame")!;
      return { view, frame, find: (t: string, v = view) => v.elements.find((e) => e.text === t || e.drawn === t)! };
    };

    test("a side added ahead of a person's edit is drawn, and their edit is not drawn over", () => {
      const { view, frame, find } = start();
      const a = find("Side A");
      const touched = board([...view.elements.filter((e) => e.key !== a.key), { ...a, text: "Side A, as I'd put it", by: "u:dana" }]);
      const { res, view: after } = run(touched, "map", ["--in", frame.key], "Q?\n  C1?\n    Side Z @ravi\n    Side A @dana\n    Side B @lee");
      expect(after.elements.filter((e) => e.text === "Side Z")).toHaveLength(1);
      expect(after.get(a.key)?.text).toBe("Side A, as I'd put it");
      expect(res.status).toContain(`beside the map: ${a.key} "Side A, as I'd put it"`);
      for (const e of after.elements.filter((e) => e.map && e.kind === "sticky" && e.key !== a.key)) expect(overlap(elementBox(e), elementBox(after.get(a.key)!))).toBe(false);
      // Samvit's face sits on Side Z, not on the person's sticky.
      const z = elementBox(after.elements.find((e) => e.text === "Side Z")!);
      const ravi = after.elements.find((e) => e.kind === "stamp" && e.who === "ravi")!;
      expect(overlap(elementBox(ravi), z)).toBe(true);
      expect(overlap(elementBox(ravi), elementBox(after.get(a.key)!))).toBe(false);
    });

    test("taking a person's words and adding a side in one redraw draws each line once", () => {
      const { view, frame, find } = start();
      const a = find("Side A");
      const touched = board([...view.elements.filter((e) => e.key !== a.key), { ...a, text: "Side A (person)", by: "u:dana" }]);
      const { res, view: after } = run(touched, "map", ["--in", frame.key], "Q?\n  C1?\n    Side Z @ravi\n    Side A (person) @dana\n    Side B @lee");
      expect(after.elements.filter((e) => e.text === "Side Z")).toHaveLength(1);
      expect(after.elements.filter((e) => e.text === "Side A (person)")).toHaveLength(1);
      expect(res.status).not.toContain("kept a person's version");
    });

    const yesNo = "Q?\n  C1?\n    Yes\n    No\n  C2?\n    Yes\n    No";
    test("the same words under two cruxes stay with their own crux", () => {
      for (let i = 0; i < 20; i++) {
        const { view } = run(board([]), "map", ["--at", "0,0"], yesNo);
        const frame = view.elements.find((e) => e.kind === "frame")!;
        const c2 = view.elements.find((e) => e.text === "C2?")!;
        const yes2 = view.elements.find((e) => e.text === "Yes" && e.under === "C2?")!;
        const touched = board([...view.elements.filter((e) => e.key !== yes2.key), { ...yes2, text: "Yes, clearly", by: "u:dana" }]);
        const { view: after } = run(touched, "map", ["--in", frame.key], yesNo);
        // C1 keeps its own "Yes"; C2 gets a fresh one clear of the person's rewrite.
        const yes1 = view.elements.find((e) => e.text === "Yes" && e.under === "C1?")!;
        expect(after.get(yes1.key)?.under).toBe("C1?");
        expect(after.elements.filter((e) => e.text === "Yes" && e.under === "C2?")).toHaveLength(1);
        const fresh = after.elements.find((e) => e.text === "Yes" && e.under === "C2?")!;
        expect(overlap(elementBox(fresh), elementBox(after.get(yes2.key)!))).toBe(false);
      }
    });

    test("a person's recolor (same words) is held in its own crux's slot", () => {
      for (let i = 0; i < 20; i++) {
        const { view } = run(board([]), "map", ["--at", "0,0"], yesNo);
        const frame = view.elements.find((e) => e.kind === "frame")!;
        const c2 = view.elements.find((e) => e.text === "C2?")!;
        const yes2 = view.elements.find((e) => e.text === "Yes" && e.under === "C2?")!;
        const touched = board([...view.elements.filter((e) => e.key !== yes2.key), { ...yes2, color: "green", by: "u:dana" }]);
        const { view: after } = run(touched, "map", ["--in", frame.key], yesNo);
        expect(after.elements.find((e) => e.kind === "connector" && e.from === c2.key && e.to === yes2.key)).toBeDefined();
        expect(after.elements.filter((e) => e.text === "Yes")).toHaveLength(2);
      }
    });

    test("a person's side under a reworded crux stays in that crux's column, not another's", () => {
      for (let i = 0; i < 20; i++) {
        const { view } = run(board([]), "map", ["--at", "0,0"], yesNo);
        const frame = view.elements.find((e) => e.kind === "frame")!;
        const yes2 = view.elements.find((e) => e.text === "Yes" && e.under === "C2?")!;
        const yes1 = view.elements.find((e) => e.text === "Yes" && e.under === "C1?")!;
        const touched = board([...view.elements.filter((e) => e.key !== yes2.key), { ...yes2, color: "green", by: "u:dana" }]);
        const { view: after } = run(touched, "map", ["--in", frame.key], yesNo.replace("C2?", "C2 reworded?"));
        const c1 = after.elements.find((e) => e.text === "C1?")!;
        const c2 = after.elements.find((e) => e.text === "C2 reworded?")!;
        // C1 keeps its own "Yes"; the person's recolored "Yes" goes with C2.
        expect(after.elements.find((e) => e.kind === "connector" && e.from === c1.key && e.to === yes1.key)).toBeDefined();
        expect(after.elements.find((e) => e.kind === "connector" && e.from === c2.key && e.to === yes2.key)).toBeDefined();
      }
    });

    test("reordering cruxes keeps a person's arrow on the same crux's side", () => {
      for (let i = 0; i < 20; i++) {
        const { view } = run(board([]), "map", ["--at", "0,0"], yesNo);
        const frame = view.elements.find((e) => e.kind === "frame")!;
        const c2 = view.elements.find((e) => e.text === "C2?")!;
        const yes2 = view.elements.find((e) => e.text === "Yes" && e.under === "C2?")!;
        const withArrow = board([...view.elements,
          { key: "el_note", kind: "sticky", rev: 1, by: "u:lee", x: -400, y: 0, w: 200, h: 160, text: "note" } as ArtifactElement,
          { key: "el_arrow", kind: "connector", rev: 1, by: "u:lee", from: "el_note", to: yes2.key } as ArtifactElement]);
        const { view: after } = run(withArrow, "map", ["--in", frame.key], "Q?\n  C2?\n    Yes\n    No\n  C1?\n    Yes\n    No");
        expect(after.get("el_arrow")!.to).toBe(yes2.key);
        expect(after.get(yes2.key)?.under).toBe("C2?");
      }
    });

    test("a crux reworded and moved keeps a person's side the tree still says", () => {
      const { view } = run(board([]), "map", ["--at", "0,0"], "Q?\n  C1?\n    Side A\n    Side B\n  C2?\n    Side C\n    Side D");
      const frame = view.elements.find((e) => e.kind === "frame")!;
      const a = view.elements.find((e) => e.text === "Side A")!;
      const touched = board([...view.elements.filter((e) => e.key !== a.key), { ...a, text: "Side A (person)", by: "u:dana" }]);
      const { res, view: after } = run(touched, "map", ["--in", frame.key], "Q?\n  C2?\n    Side C\n    Side D\n  C1 reworded?\n    Side A (person)\n    Side B");
      expect(after.elements.filter((e) => e.text === "Side A (person)")).toHaveLength(1);
      expect(res.status).not.toContain("beside the map");
      const stickies = after.elements.filter((e) => e.kind === "sticky");
      for (let i = 0; i < stickies.length; i++) for (let j = i + 1; j < stickies.length; j++) expect(overlap(elementBox(stickies[i]), elementBox(stickies[j]))).toBe(false);
    });

    test("a side whose crux is dropped stays beside the map, clear of the redraw", () => {
      const { view } = run(board([]), "map", ["--at", "0,0"], "Q?\n  C1?\n    Side A\n    Side B\n  C2?\n    Side C\n    Side D");
      const frame = view.elements.find((e) => e.kind === "frame")!;
      const a = view.elements.find((e) => e.text === "Side A")!;
      const touched = board([...view.elements.filter((e) => e.key !== a.key), { ...a, text: "Side A (person)", by: "u:dana" }]);
      const { view: after } = run(touched, "map", ["--in", frame.key], "Q?\n  C2?\n    Side C\n    Side D");
      for (const e of after.elements.filter((e) => e.kind === "sticky" && e.key !== a.key)) expect(overlap(elementBox(e), elementBox(after.get(a.key)!))).toBe(false);
      expect(contains(elementBox(after.get(frame.key)!), elementBox(after.get(a.key)!))).toBe(true);
    });

    test("a duplicated map redraws as itself, with no doubled sides", () => {
      const { view } = run(board([]), "map", ["--at", "0,0"], "Q?\n  C1?\n    Side A\n    Side B\n  C2?\n    Side C\n    Side D");
      const frame = view.elements.find((e) => e.kind === "frame")!;
      const { ops, map } = cloneOps(view.elements, 0, 3000, 999);
      const copies = ops.flatMap((o) => ("put" in o ? [{ ...(o.put as any), key: o.k, rev: 1, by: "u:lee" } as ArtifactElement] : []));
      // A person's Duplicate makes the copies theirs; an agent then redraws the copy.
      const both = board([...view.elements, ...copies]);
      const copyKey = map.get(frame.key)!;
      const { view: after } = run(both, "map", ["--in", copyKey], "Q?\n  C1?\n    Side A\n    Side B\n  C2?\n    Side C sharper\n    Side D");
      const inCopy = after.elements.filter((e) => e.map === copyKey && e.kind === "sticky");
      // Each line once: the copy's own pieces are kept, the changed line is drawn, and the copy's old "Side C" stays beside it.
      expect(inCopy.map((e) => e.text).sort()).toEqual(["Side A", "Side B", "Side C", "Side C sharper", "Side D"]);
      for (let i = 0; i < inCopy.length; i++) for (let j = i + 1; j < inCopy.length; j++) expect(overlap(elementBox(inCopy[i]), elementBox(inCopy[j]))).toBe(false);
      // The original map is untouched.
      expect(view.elements.filter((e) => e.map === frame.key).every((e) => after.get(e.key)?.text === e.text)).toBe(true);
    });

    test("a face a person drags to another side stays there, once, until the tree moves it", () => {
      const { view, frame, find } = start();
      const face = view.elements.find((e) => e.kind === "stamp" && e.who === "dana")!;
      const b = elementBox(find("Side B"));
      // A drag writes only x and y, so the face stays the agent's.
      const dragged = board([...view.elements.filter((e) => e.key !== face.key), { ...face, x: b.x + 120, y: b.y + b.h - 28 }]);
      const { res, view: after } = run(dragged, "map", ["--in", frame.key], base);
      expect(after.elements.filter((e) => e.kind === "stamp" && e.who === "dana")).toHaveLength(1);
      expect(after.get(face.key)).toMatchObject({ x: b.x + 120 });
      expect(res.status).toContain(`@dana's face was moved onto ${find("Side B").key} "Side B"`);
      // The Scribe takes the move into the tree: the same face settles on Side B.
      const { res: res2, view: settled } = run(after, "map", ["--in", frame.key], "Q?\n  C1?\n    Side A\n    Side B @lee @dana");
      expect(settled.elements.filter((e) => e.kind === "stamp" && e.who === "dana").map((e) => e.key)).toEqual([face.key]);
      expect(overlap(elementBox(settled.get(face.key)!), elementBox(settled.get(find("Side B").key)!))).toBe(true);
      expect(res2.status).not.toContain("was moved onto");
    });

    test("a face a person resized stays theirs, once, with no rewrite notice", () => {
      const { view, frame } = start();
      const face = view.elements.find((e) => e.kind === "stamp" && e.who === "dana")!;
      const resized = board([...view.elements.filter((e) => e.key !== face.key), { ...face, size: 80, by: "u:dana" }]);
      const { res, view: after } = run(resized, "map", ["--in", frame.key], base);
      expect(after.elements.filter((e) => e.kind === "stamp" && e.who === "dana")).toHaveLength(1);
      expect(after.get(face.key)?.size).toBe(80);
      expect(res.status).not.toContain("rewrote");
      expect(res.status).not.toMatch(/face was moved|faces? a person placed/);
    });

    test("a crux added ahead keeps a person's arrow on the crux it pointed at", () => {
      const { view, frame, find } = start();
      const c1 = find("C1?");
      const withArrow = board([...view.elements,
        { key: "el_note", kind: "sticky", rev: 1, by: "u:lee", x: -400, y: 0, w: 200, h: 160, text: "note" } as ArtifactElement,
        { key: "el_arrow", kind: "connector", rev: 1, by: "u:lee", from: "el_note", to: c1.key } as ArtifactElement]);
      const { view: after } = run(withArrow, "map", ["--in", frame.key], "Q?\n  C0 new?\n    x\n    y\n  C1?\n    Side A @dana\n    Side B @lee");
      expect(after.get(after.get("el_arrow")!.to as string)?.text).toBe("C1?");
    });

    test("a person's duplicate of a side claims nothing, so the side still redraws", () => {
      const { view, frame, find } = start();
      const a = find("Side A");
      const copy = cloneOps([a], 0, 900, 999).ops[0] as { k: string; put: Record<string, unknown> };
      expect(copy.put.map).toBeUndefined();
      expect(copy.put.slot).toBeUndefined();
      const dup = board([...view.elements, { ...(copy.put as any), key: copy.k, rev: 1, by: "u:lee" } as ArtifactElement]);
      const { view: after } = run(dup, "map", ["--in", frame.key], base.replace("Side A", "Side A sharpened"));
      expect(after.elements.filter((e) => e.text === "Side A sharpened")).toHaveLength(1);
      expect(after.get(copy.k)?.text).toBe("Side A");
    });

    test("copying the whole map frame makes a second map of its own", () => {
      const { view, frame } = start();
      const { ops, map } = cloneOps(view.elements, 0, 2000, 999);
      const tagged = ops.filter((o) => "put" in o && (o.put as any).map);
      expect(tagged.length).toBeGreaterThan(0);
      for (const o of tagged) expect((o as any).put.map).toBe(map.get(frame.key));
    });

    test("faces on a person's kept sticky wrap onto its real edge", () => {
      const { view, frame, find } = start();
      const a = find("Side A");
      const touched = board([...view.elements.filter((e) => e.key !== a.key), { ...a, text: "mine", by: "u:dana" }]);
      const { view: after } = run(touched, "map", ["--in", frame.key], "Q?\n  C1?\n    mine @a1 @a2 @a3 @a4 @a5 @a6\n    Side B @lee");
      const kept = elementBox(after.get(a.key)!);
      for (const f of after.elements.filter((e) => e.kind === "stamp" && /^a\d$/.test(String(e.who)))) {
        const b = elementBox(f);
        expect(b.x).toBeGreaterThanOrEqual(kept.x);
        expect(b.x + b.w).toBeLessThanOrEqual(kept.x + kept.w);
      }
      expect(contains(elementBox(after.get(frame.key)!), elementBox(after.elements.find((e) => e.who === "a6")!))).toBe(true);
      // The wrapped row stays clear of the Agreed block below.
      const { view: withAgreed } = run(touched, "map", ["--in", frame.key], "Q?\n  C1?\n    mine @a1 @a2 @a3 @a4 @a5 @a6\n    Side B @lee\nAgreed:\n  yes @a1");
      const label = elementBox(withAgreed.elements.find((e) => e.text === "**Agreed**")!);
      for (const f of withAgreed.elements.filter((e) => e.kind === "stamp" && e.y !== undefined && Number(e.y) < label.y + 40 && /^a\d$/.test(String(e.who)))) {
        expect(Number(f.y) + 56 + 16).toBeLessThanOrEqual(label.y);
      }
    });
  });

  test("--in refuses a frame map did not draw", () => {
    const plain = board([{ key: "el_f", kind: "frame", rev: 1, x: 0, y: 0, w: 400, h: 300, title: "Ideas" } as ArtifactElement]);
    expect(() => run(plain, "map", ["--in", "el_f"], TREE)).toThrow(/not a crux map/);
  });
});

describe("a map is never re-laid by anything else", () => {
  const drawn = () => {
    const { view } = run(board([]), "map", ["--title", "Billing", "--at", "0,0"], TREE);
    return { view, frame: view.elements.find((e) => e.kind === "frame")! };
  };

  test("reflow of the map frame is refused", () => {
    const { view, frame } = drawn();
    expect(() => run(view, "reflow", [frame.key])).toThrow(/crux map, which lays itself out/);
  });

  test("an agent may not fold it, nor wrap its pieces into working notes", () => {
    const { view, frame } = drawn();
    expect(() => run(view, "collapse", [frame.key])).toThrow(/stays open/);
    const side = view.elements.find((e) => e.kind === "sticky")!;
    expect(() => run(view, "frame", ["Working notes", side.key, "--collapse"])).toThrow(/never folded into working notes/);
    expect(() => run(view, "frame", ["Working notes", frame.key, "--collapse"])).toThrow(/a crux map: a map is never folded/);
    // Nor fold a frame that holds the map.
    const theme = board([...view.elements, { key: "el_theme", kind: "frame", rev: 1, by: "s:scribe", x: -100, y: -100, w: Number(frame.w) + 400, h: Number(frame.h) + 400, title: "Billing" } as ArtifactElement]);
    expect(() => run(theme, "collapse", ["el_theme"])).toThrow(/which holds it, is not folded/);
    // A person still can.
    expect(() => run(view, "collapse", [frame.key], undefined, {})).not.toThrow();
  });

  test("organizing the board moves the map whole and leaves its layout", () => {
    const { view, frame } = drawn();
    const withStray = board([...view.elements, { key: "el_far", kind: "frame", rev: 1, by: "s:scribe", x: -3000, y: -3000, w: 400, h: 300, title: "Other" } as ArtifactElement]);
    const { view: after } = run(withStray, "reflow", []);
    const dx = Number(after.get(frame.key)!.x) - Number(frame.x), dy = Number(after.get(frame.key)!.y) - Number(frame.y);
    for (const e of view.elements.filter((e) => e.map === frame.key && e.kind !== "connector")) {
      expect(Number(after.get(e.key)!.x) - Number(e.x)).toBe(dx);
      expect(Number(after.get(e.key)!.y) - Number(e.y)).toBe(dy);
    }
    expect(after.get(frame.key)!.w).toBe(frame.w);
  });

  test("board read marks it a crux map", () => {
    const { view, frame } = drawn();
    expect(describeBoard(view)).toContain(`${frame.key}`);
    expect(describeBoard(view)).toContain("crux map (redraw with `map --in`)");
  });
});
