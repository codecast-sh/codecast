import { describe, expect, test } from "bun:test";
import { artifactView, type VerbContext } from "./spec";
import { foldOps, toElement, type ArtifactElement, type ElementState } from "./core";
import { boardSpec, describeBoard } from "./board";
import { parseCruxMap } from "./boardLayout";
import { elementBox, contains, type Box } from "./boardGeometry";

const TREE = `Commit to a launch date now, or launch once it demonstrably works?
  Is it good enough today?
    Yes: people get real value from it now @ashot
    Not yet: half the eval cases still fail @jasonbenn @samvit
  ★ Users go unmatched: network too small, or the process?
    Network: too few people on it to match @ashot
    Process: matches exist, the flow loses them @jasonbenn @samvit
Agreed:
  Everyone wants a full launch, not just a post @ashot @jasonbenn @samvit
Settle:
  Give it to four people today; their outcomes decide @samvit
  ct-96006
  Open: would a four-person test settle the main crux?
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
    expect(m.root).toBe("Commit to a launch date now, or launch once it demonstrably works?");
    expect(m.cruxes.map((c) => [c.text, c.named])).toEqual([
      ["Is it good enough today?", false],
      ["★ Users go unmatched: network too small, or the process?", true],
    ]);
    expect(m.cruxes[0].sides).toEqual([
      { text: "Yes: people get real value from it now", who: ["ashot"] },
      { text: "Not yet: half the eval cases still fail", who: ["jasonbenn", "samvit"] },
    ]);
    expect(m.agreed[0].who).toEqual(["ashot", "jasonbenn", "samvit"]);
    // Proposals carry no faces; the Open line reads last.
    expect(m.settle).toEqual(["Give it to four people today; their outcomes decide", "ct-96006", "Open: would a four-person test settle the main crux?"]);
  });

  test("an @ inside the words is not a face", () => {
    expect(parseCruxMap("Q?\n  C?\n    email me @ noon, says @ashot\n    no").cruxes[0].sides[0]).toEqual({ text: "email me @ noon, says", who: ["ashot"] });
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
  const drawn = () => run(board([]), "map", ["--title", "Launch", "--at", "0,0"], TREE);

  test("draws one map frame holding everything, tagged for redraw", () => {
    const { res, view } = drawn();
    expect(res.status).toContain("laid out a crux map: 2 cruxes, 4 sides, 9 faces");
    const frame = view.elements.find((e) => e.kind === "frame")!;
    expect(frame).toMatchObject({ layout: "map", title: "Launch" });
    const rest = view.elements.filter((e) => e.key !== frame.key);
    for (const e of rest) expect(e.map).toBe(frame.key);
    for (const e of rest.filter((e) => e.kind !== "connector")) expect(contains(elementBox(frame), elementBox(e))).toBe(true);
    expect(rest.filter((e) => e.kind === "card").map((e) => e.ref)).toEqual(["ct-96006"]);
    expect(rest.find((e) => e.text === "Open: would a four-person test settle the main crux?")?.color).toBe("violet");
    expect(rest.find((e) => e.text === "Give it to four people today; their outcomes decide")?.color).toBe("blue");
    expect(rest.find((e) => e.text === "Everyone wants a full launch, not just a post")?.color).toBe("green");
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
    expect(onSticky("Network: too few people on it to match")).toEqual(["ashot"]);
    expect(onSticky("Process: matches exist, the flow loses them")).toEqual(["jasonbenn", "samvit"]);
    expect(onSticky("Give it to four people today; their outcomes decide")).toEqual([]);
  });

  test("--in redraws in place, replacing what it drew and keeping a person's work", () => {
    const first = drawn().view;
    const frame = first.elements.find((e) => e.kind === "frame")!;
    const side = first.elements.find((e) => e.text === "Network: too few people on it to match")!;
    // A person rewords one side and adds their own sticky inside the frame.
    const touched = board([
      ...first.elements.filter((e) => e.key !== side.key),
      { ...side, text: "Network: nobody in SF yet", by: "u:ashot" },
      { key: "el_mine", kind: "sticky", rev: 1, by: "u:jason", x: Number(frame.x) + 50, y: Number(frame.y) + Number(frame.h) - 200, w: 200, h: 160, text: "mine", map: undefined } as ArtifactElement,
    ]);
    const { res, view } = run(touched, "map", ["--in", frame.key], TREE.replace("from it now @ashot", "from it now @ashot @samvit"));
    expect(res.status).toContain("redrew a crux map");
    expect(res.status).toContain(`kept 1 element a person changed: ${side.key} "Network: nobody in SF yet"`);
    expect(view.elements.filter((e) => e.kind === "frame")).toHaveLength(1);
    expect(view.get(frame.key)).toMatchObject({ x: frame.x, y: frame.y, layout: "map", title: "Launch" });
    expect(view.get(side.key)?.text).toBe("Network: nobody in SF yet");
    expect(view.get("el_mine")).toBeDefined();
    // The old agent-drawn pieces are gone; one fresh set replaces them.
    expect(view.elements.filter((e) => e.text === "Is it good enough today?")).toHaveLength(1);
    expect(contains(elementBox(view.get(frame.key)!), elementBox(view.get("el_mine")!))).toBe(true);
    expect(view.elements.filter((e) => e.kind === "stamp" && e.who === "samvit")).toHaveLength(4);
  });

  test("--in refuses a frame map did not draw", () => {
    const plain = board([{ key: "el_f", kind: "frame", rev: 1, x: 0, y: 0, w: 400, h: 300, title: "Ideas" } as ArtifactElement]);
    expect(() => run(plain, "map", ["--in", "el_f"], TREE)).toThrow(/not a crux map/);
  });
});

describe("a map is never re-laid by anything else", () => {
  const drawn = () => {
    const { view } = run(board([]), "map", ["--title", "Launch", "--at", "0,0"], TREE);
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
