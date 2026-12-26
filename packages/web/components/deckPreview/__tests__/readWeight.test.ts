// What the reader keeps of text is bounded in units of drawing (weight.ts), so that no shape and no table row is much
// more than a frame to draw: text past the cap is cut, and the deck says so. Everything the page draws is measured
// the same way, by the same functions.
// Run: bun test components/deckPreview/__tests__/readWeight.test.ts
import { describe, expect, test } from "bun:test";
import { DECK_MAX_DRAWN, DECK_MAX_LAYER_UNITS, DECK_MAX_ROW_UNITS, DECK_MAX_SHAPE_UNITS } from "../limits";
import { parseDeckPreview } from "../parse";
import type { Para, Shape } from "../model";
import { Spend } from "../spend";
import { PIECE, Units, cellWeight, drawnWeight, layerWeight, paraWeight, rowWeight, shapeWeight, slideWeight, textUnits } from "../weight";
import { ticksOf } from "../../docPreview/layout";
import { deckOf, layoutOf, masterOf, para, run, sp, table, tc, title, tr } from "./deckFixture";

const read = async (shapes: string | string[], extra: Partial<Parameters<typeof deckOf>[0]> = {}) => parseDeckPreview(deckOf({ slides: Array.isArray(shapes) ? shapes : [shapes], ...extra }), "a.pptx");
/** What a shape's text weighs, which is what its cap is spent on. */
const textOf = (s: Shape) => shapeWeight(s) - 2;
/** A shape whose text is `paras` paragraphs of `runs` alternating runs of `chars` characters each. */
const heavy = (paras: number, runs: number, chars: number, extra = {}) =>
  sp({ name: "Heavy", box: [0, 0, 1000, 1000], paras: Array.from({ length: paras }, () => para(Array.from({ length: runs }, (_, j) => run("x".repeat(chars), j & 1 ? 'b="1"' : "")).join(""))).join(""), ...extra });

describe("the weight of what is read", () => {
  test("a paragraph weighs its own cost, its runs and its text; a line break is a line; a table is its frame and a unit for each column", async () => {
    const d = await read(sp({ box: [0, 0, 10, 10], paras: para(run("x".repeat(250)) + run("y", 'b="1"') + "<a:br/>" + run("z")) }) + table([0, 0, 100, 100], [50, 50], [tr([tc("a"), tc("b")])]));
    const [s, t] = d.slides[0].shapes;
    const p = (s as Extract<Shape, { k: "sp" }>).text!.paras[0];
    expect(p.runs).toHaveLength(4);
    expect(paraWeight(p)).toBe(3 + 4 + textUnits(250 + 1 + 100 + 1));
    expect(shapeWeight(s)).toBe(2 + paraWeight(p));
    const row = (t as Extract<Shape, { k: "tbl" }>).rows[0];
    expect(cellWeight(row.cells[0])).toBe(2 + 3 + 1 + 1);
    expect(rowWeight(row)).toBe(1 + 2 * cellWeight(row.cells[0]));
    expect(shapeWeight(t)).toBe(2 + 2);
    expect(drawnWeight(t)).toBe(2 + 2 + rowWeight(row));
    expect(PIECE).toBe(400);
  });
});

describe("the text of one shape and of one table row is capped in units", () => {
  test("a shape with a lot of text keeps what fits its cap and the deck says it was cut", async () => {
    const d = await read(heavy(100, 30, 60));
    const [s] = d.slides[0].shapes;
    expect(textOf(s)).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    expect(textOf(s)).toBeGreaterThan(DECK_MAX_SHAPE_UNITS - 200);
    expect(d.cut).toBe(true);
  });

  test("one paragraph of many runs, and one run of many characters, are cut at the cap too", async () => {
    const many = await read(heavy(1, 1000, 1));
    expect(many.cut).toBe(false);
    const runs = await read(heavy(1, 1000, 400));
    expect(textOf(runs.slides[0].shapes[0])).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    expect(runs.slides[0].shapes[0].k === "sp" && runs.slides[0].shapes[0].text!.paras[0].runs.length).toBeGreaterThan(100);
    expect(runs.cut).toBe(true);
    const one = await read(heavy(1, 3, 90_000));
    expect(textOf(one.slides[0].shapes[0])).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    expect(textOf(one.slides[0].shapes[0])).toBeGreaterThan(DECK_MAX_SHAPE_UNITS - 200);
    expect(one.cut).toBe(true);
  });

  test("text that fits is kept whole and nothing is said", async () => {
    const d = await read(heavy(10, 10, 100));
    expect(d.cut).toBe(false);
    expect(shapeWeight(d.slides[0].shapes[0])).toBe(2 + 10 * (3 + 10 + 10));
  });

  test("every shape has a cap of its own, and a group's children each", async () => {
    const d = await read(Array.from({ length: 3 }, () => heavy(100, 30, 60)).join(""));
    expect(d.slides[0].shapes.map((s) => textOf(s) <= DECK_MAX_SHAPE_UNITS)).toEqual([true, true, true]);
    expect(d.slides[0].shapes.every((s) => textOf(s) > DECK_MAX_SHAPE_UNITS - 200)).toBe(true);
  });

  test("the cells of one row share the row's cap, and the next row has its own", async () => {
    const cell = (n: number) => tc("x").replace(/<a:p>.*<\/a:p>/, Array.from({ length: n }, () => para(run("y".repeat(300)))).join(""));
    const d = await read(table([0, 0, 100, 100], [10, 10, 10, 10, 10], [tr(Array.from({ length: 5 }, () => cell(100))), tr(Array.from({ length: 5 }, () => cell(1)))]));
    const t = d.slides[0].shapes[0] as Extract<Shape, { k: "tbl" }>;
    expect(t.rows).toHaveLength(2);
    expect(rowWeight(t.rows[0])).toBeLessThanOrEqual(DECK_MAX_ROW_UNITS + 1 + 2 * 5);
    expect(rowWeight(t.rows[0])).toBeGreaterThan(DECK_MAX_ROW_UNITS - 200);
    expect(rowWeight(t.rows[1])).toBe(1 + 5 * (2 + 3 + 1 + 3));
    expect(d.cut).toBe(true);
  });

  test("the shapes of a master or a layout share one cap for the whole part, smaller than a shape's", async () => {
    expect(DECK_MAX_LAYER_UNITS).toBeLessThan(DECK_MAX_SHAPE_UNITS);
    const shapes = Array.from({ length: 5 }, (_, i) => heavy(20, 5, 100, { name: `M${i}` })).join("");
    const m = await read(title("x"), { master: masterOf(shapes) });
    expect(m.layers).toHaveLength(1);
    expect(m.layers[0].reduce((n, s) => n + shapeWeight(s), 0)).toBeLessThanOrEqual(DECK_MAX_LAYER_UNITS + 2 * 5);
    expect(m.cut).toBe(true);
    const l = await read(title("x"), { layout: layoutOf(shapes) });
    expect(l.layers[l.slides[0].layers[0]].reduce((n, s) => n + shapeWeight(s), 0)).toBeLessThanOrEqual(DECK_MAX_LAYER_UNITS + 2 * 5);
  });
});

describe("text that was cut ends with an ellipsis", () => {
  const lastPara = (s: Shape) => {
    const paras = s.k === "sp" && s.text ? s.text.paras : [];
    return paras[paras.length - 1];
  };

  test("the last paragraph of a shape cut at its cap says so, and a shape that was kept whole does not", async () => {
    const d = await read(heavy(100, 30, 60) + heavy(2, 2, 10, { name: "Small" }));
    const [cut, whole] = d.slides[0].shapes;
    expect(lastPara(cut).cut).toBe(true);
    expect(s_paras(cut).slice(0, -1).some((p) => p.cut)).toBe(false);
    expect(textOf(cut)).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    expect(lastPara(whole).cut).toBeUndefined();
  });

  test("so does one cut in the middle of a run, one with breaks past the cap, and the last paragraph of a cell", async () => {
    expect(lastPara((await read(heavy(1, 1, 400_000))).slides[0].shapes[0]).cut).toBe(true);
    expect(lastPara((await read(sp({ box: [0, 0, 10, 10], paras: para(run("x") + "<a:br/>".repeat(DECK_MAX_SHAPE_UNITS * 2)) }))).slides[0].shapes[0]).cut).toBe(true);
    const cell = tc("x").replace(/<a:p>.*<\/a:p>/, Array.from({ length: 400 }, () => para(run("y".repeat(300)))).join(""));
    const t = (await read(table([0, 0, 100, 100], [10], [tr([cell])]))).slides[0].shapes[0] as Extract<Shape, { k: "tbl" }>;
    const paras = t.rows[0].cells[0].paras;
    expect(paras[paras.length - 1].cut).toBe(true);
    expect(paras.slice(0, -1).some((p) => p.cut)).toBe(false);
  });
});

const s_paras = (s: Shape): Para[] => (s.k === "sp" && s.text ? s.text.paras : []);

describe("ordinary text in other scripts is not charged for what only hostile text costs", () => {
  const SAMPLES: Record<string, string> = {
    english: "The quick brown fox jumps over the lazy dog, and the dog does not mind. ",
    russian: "\u0421\u044a\u0435\u0448\u044c \u0435\u0449\u0451 \u044d\u0442\u0438\u0445 \u043c\u044f\u0433\u043a\u0438\u0445 \u0444\u0440\u0430\u043d\u0446\u0443\u0437\u0441\u043a\u0438\u0445 \u0431\u0443\u043b\u043e\u043a, \u0434\u0430 \u0432\u044b\u043f\u0435\u0439 \u0447\u0430\u044e. ",
    greek: "\u039f\u03b9 \u03ac\u03bd\u03b8\u03c1\u03c9\u03c0\u03bf\u03b9 \u03b5\u03af\u03bd\u03b1\u03b9 \u03b5\u03bb\u03b5\u03cd\u03b8\u03b5\u03c1\u03bf\u03b9 \u03ba\u03b1\u03b9 \u03af\u03c3\u03bf\u03b9 \u03c3\u03c4\u03b7\u03bd \u03b1\u03be\u03b9\u03bf\u03c0\u03c1\u03ad\u03c0\u03b5\u03b9\u03b1. ",
    arabic: "\u064a\u0648\u0644\u062f \u062c\u0645\u064a\u0639 \u0627\u0644\u0646\u0627\u0633 \u0623\u062d\u0631\u0627\u0631\u0627 \u0645\u062a\u0633\u0627\u0648\u064a\u0646 \u0641\u064a \u0627\u0644\u0643\u0631\u0627\u0645\u0629 \u0648\u0627\u0644\u062d\u0642\u0648\u0642. ",
    chinese: "\u4eba\u4eba\u751f\u800c\u81ea\u7531\uff0c\u5728\u5c0a\u4e25\u548c\u6743\u5229\u4e0a\u4e00\u5f8b\u5e73\u7b49\u3002",
  };
  const text = (name: string, n: number) => SAMPLES[name].repeat(Math.ceil(n / SAMPLES[name].length)).slice(0, n);
  const only = (d: Awaited<ReturnType<typeof read>>) => d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>;

  for (const name of ["russian", "greek", "arabic", "chinese"]) {
    test(`${name} text of 5,000 characters in a shape is kept whole and the deck is not cut`, async () => {
      const d = await read(sp({ box: [0, 0, 10, 10], paras: para(run(text(name, 5_000))) }));
      expect(d.cut).toBe(false);
      expect(only(d).text!.paras[0].runs.map((r) => r.t).join("")).toBe(text(name, 5_000));
    });
  }

  test("a Russian paragraph weighs at most about twice an English one of the same length, and a Greek one and a Chinese one as well", async () => {
    const w = async (name: string) => paraWeight(only(await read(sp({ box: [0, 0, 10, 10], paras: para(run(text(name, 5_000))) }))).text!.paras[0]);
    const english = await w("english");
    for (const name of ["russian", "greek", "chinese"]) expect(await w(name)).toBeLessThanOrEqual(english * 2);
    expect(await w("arabic")).toBeLessThanOrEqual(english * 40);
  });

  test("a word of 100,000 letters, quotes alone, and a letter and a quote in turn are still cut near the start of a shape", async () => {
    for (const hostile of ["\u0436".repeat(100_000), "\u201c".repeat(100_000), "a\u2019".repeat(50_000), "a\u0436".repeat(50_000), "\u0436".repeat(64) + "a", "\u0627".repeat(50_000)]) {
      const d = await read(sp({ box: [0, 0, 10, 10], paras: para(run(hostile.length > 100 ? hostile : hostile.repeat(1_500))) }));
      const kept = only(d).text!.paras[0].runs.map((r) => r.t).join("").length;
      expect(d.cut).toBe(true);
      expect(kept).toBeLessThan(5_000);
    }
  });

  test("a row of runs each just under the length of a word is one word: it is cut as one run of them is", async () => {
    const piece = "\u0436".repeat(60);
    const d = await read(sp({ box: [0, 0, 10, 10], paras: para(Array.from({ length: 1_000 }, (_, i) => run(piece, i % 2 ? 'b="1"' : "")).join("")) }));
    expect(d.cut).toBe(true);
    expect(only(d).text!.paras[0].runs.map((r) => r.t).join("").length).toBeLessThan(5_000);
  });
});

describe("a word goes on across the runs of a paragraph", () => {
  const piece = "\u0436".repeat(60);
  const runsOf = (n: number) => para(Array.from({ length: n }, (_, i) => run(piece, i % 2 ? 'b="1"' : "")).join(""));
  const one = (n: number) => para(run(piece.repeat(n)));
  const only = (d: Awaited<ReturnType<typeof read>>) => d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>;

  test("the weight of runs that each end inside a word is the weight of the same text in one run", async () => {
    const split = only(await read(sp({ box: [0, 0, 10, 10], paras: runsOf(20) }))).text!.paras[0];
    const whole = only(await read(sp({ box: [0, 0, 10, 10], paras: one(20) }))).text!.paras[0];
    expect(split.runs).toHaveLength(20);
    // A run is an element of its own, so the runs cost their count more and the text costs what it does in one.
    expect(paraWeight(split) - 20).toBe(paraWeight(whole) - 1);
  });

  test("a run cut in the middle of a word it joins is cut by that word: the shape weighs no more than its cap", async () => {
    const d = await read(sp({ box: [0, 0, 10, 10], paras: para(run(piece) + run("\u0436".repeat(50_000), 'b="1"')) }));
    expect(d.cut).toBe(true);
    const shape = only(d);
    expect(textOf(shape)).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    // And it is the whole of the room: one more letter would not fit.
    expect(textOf(shape)).toBeGreaterThan(DECK_MAX_SHAPE_UNITS - 3);
  });

  test("what a shape keeps of text that is cut is the same, in runs of a word's length or in one", async () => {
    const kept = async (paras: string) => only(await read(sp({ box: [0, 0, 10, 10], paras }))).text!.paras[0].runs.map((r) => r.t).join("").length;
    const split = await kept(runsOf(1_000));
    const whole = await kept(one(1_000));
    expect(split).toBeLessThan(piece.length * 1_000);
    expect(Math.abs(split - whole)).toBeLessThan(piece.length * 4);
  });
});

describe("a tab costs a line", () => {
  const tabs = (n: number) => sp({ box: [0, 0, 10, 10], paras: para(run("a\t".repeat(n))) });
  const paraOf = (d: Awaited<ReturnType<typeof read>>) => (d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).text!.paras[0];

  test("a paragraph of 'a' and a tab weighs a unit for each tab, and one of the same length in letters a hundredth", async () => {
    const d = await read(tabs(1_000));
    expect(paraWeight(paraOf(d))).toBe(3 + 1 + 1_010);
    const plain = await read(sp({ box: [0, 0, 10, 10], paras: para(run("ab".repeat(1_000))) }));
    expect(paraWeight(paraOf(plain))).toBe(3 + 1 + 20);
  });

  test("a shape of tabs keeps what its cap leaves, in lines, and the deck says it was cut", async () => {
    const d = await read(tabs(DECK_MAX_SHAPE_UNITS * 3));
    expect(textOf(d.slides[0].shapes[0])).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    expect(textOf(d.slides[0].shapes[0])).toBeGreaterThan(DECK_MAX_SHAPE_UNITS - 10);
    expect(paraOf(d).runs[0].t.split("\t").length - 1).toBeLessThan(DECK_MAX_SHAPE_UNITS);
    expect(d.cut).toBe(true);
  });

  test("a tab that fits is kept, and a few of them cost the deck nothing", async () => {
    const d = await read(tabs(50));
    expect(paraOf(d).runs[0].t).toBe("a\t".repeat(50));
    expect(d.cut).toBe(false);
  });
});

describe("a line break inside the text of a run is white space", () => {
  test("a line feed or a carriage return in a:t is a space and never a line; a:br is the line break", async () => {
    const d = await read(sp({ box: [0, 0, 10, 10], paras: para(`<a:r><a:t>one\ntwo\r\nthree&#10;four&#13;five</a:t></a:r><a:br/>${run("six")}`) }));
    const p = (d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).text!.paras[0];
    expect(p.runs.map((r) => r.t)).toEqual(["one two  three four five", "\n", "six"]);
  });

  test("a run of a million line feeds draws no line", async () => {
    const d = await read(sp({ box: [0, 0, 10, 10], paras: para(`<a:r><a:t>${"\n".repeat(90_000)}end</a:t></a:r>`) }));
    const p = (d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).text!.paras[0];
    expect(p.runs.some((r) => r.t.includes("\n"))).toBe(false);
    expect(paraWeight(p)).toBeLessThan(3 + 1 + 1000);
  });
});

describe("what a slide shows of its layers is spent by weight", () => {
  test("a master of heavy text is counted by what it weighs, and the deck stops at a whole slide inside the deck's draws", async () => {
    const master = masterOf(Array.from({ length: 10 }, (_, i) => heavy(8, 10, 100, { name: `M${i}` })).join(""));
    const d = await read(Array.from({ length: 1000 }, () => title("x")), { master });
    const weight = d.slides.reduce((n, s) => n + slideWeight(s, d.layers), 0);
    expect(weight).toBeLessThanOrEqual(DECK_MAX_DRAWN);
    expect(d.slides.length).toBeLessThan(1000);
    expect(d.slides.length).toBeGreaterThan(5);
    expect(d.cut).toBe(true);
    expect(layerWeight(d.layers[0])).toBeGreaterThan(500);
  });

  test("the deck's draws are spent as units: a spend refuses what it has no room for, and keeps what it has", () => {
    const spend = new Spend({ left: 1_000 });
    expect(spend.show(DECK_MAX_DRAWN - 10)).toBe(true);
    expect(spend.show(11)).toBe(false);
    expect(spend.show(10)).toBe(true);
    expect(spend.show(1)).toBe(false);
    expect(spend.exhausted).toBe(true);
  });
});

describe("what is left of a cap", () => {
  const one = { runs: [{ t: "x" }] } as unknown as Para;

  test("a paragraph fits while its frame, its runs and its text stay within the cap, and exactly at it", () => {
    const u = new Units(10);
    u.used = 6;
    // 3 for the paragraph, 1 run, no text: 6 + 4 = 10.
    expect(u.fits(1, 0)).toBe(true);
    u.used = 7;
    expect(u.fits(1, 0)).toBe(false);
    u.used = 0;
    expect(u.fits(1, 0)).toBe(true);
  });

  test("the room left for text is what the cap leaves after the paragraph's frame and its runs, in ticks, and -1 when not even the run fits", () => {
    const u = new Units(10);
    // 10 - 3 - 1 run = 6 units of text: 600 ticks, which a line break spends 100 of.
    expect(u.roomFor(1, 0)).toBe(600);
    expect(u.roomFor(1, 150)).toBe(450);
    expect(u.roomFor(1, ticksOf("\t\t"))).toBe(400);
    u.used = 8;
    expect(u.roomFor(1, 0)).toBe(-1);
    u.used = 6;
    expect(u.roomFor(1, 0)).toBe(0);
  });

  test("a paragraph taken is spent at its weight", () => {
    const u = new Units(100);
    u.take(one);
    expect(u.used).toBe(paraWeight(one));
    expect(u.used).toBe(5);
  });
});

describe("what a slide weighs", () => {
  test("its own shapes and, for each layer it shows, what that layer's shapes weigh", async () => {
    const d = await read(heavy(2, 2, 10), { master: masterOf(heavy(3, 2, 10)), layout: layoutOf(heavy(1, 2, 10)) });
    const slide = d.slides[0];
    expect(slide.layers.length).toBeGreaterThan(0);
    const own = slide.shapes.reduce((n, s) => n + drawnWeight(s), 0);
    const layers = slide.layers.reduce((n, l) => n + layerWeight(d.layers[l]), 0);
    expect(layers).toBeGreaterThan(0);
    expect(slideWeight(slide, d.layers)).toBe(own + layers);
    expect(own).toBeGreaterThan(0);
  });
});
