// The budgets that bound the whole deck rather than one slide: speaker notes, layouts, text, runs, paragraphs and the
// span of a cell. Each is read past its cap and must stop at it, and say so.
// Run: bun test components/deckPreview/__tests__/readBudgets.test.ts
import { describe, expect, test } from "bun:test";
import { DECK_MAX_CHARS, DECK_MAX_LAYOUTS, DECK_MAX_NOTE_CHARS, DECK_MAX_NOTES_TOTAL, DECK_MAX_PARAS, DECK_MAX_RUN_CHARS, DECK_MAX_RUNS, DECK_MAX_COLS, DECK_MAX_MASTERS } from "../limits";
import { parseDeckPreview } from "../parse";
import type { DeckPreviewData, Shape } from "../model";
import { deckOf, layoutOf, masterOf, para, run, sp, table, tc, title, tr } from "./deckFixture";

const textOf = (d: DeckPreviewData) => d.slides.flatMap((s) => s.shapes).reduce((n, s: Shape) => n + (s.k === "sp" ? (s.text?.paras ?? []).reduce((m, p) => m + p.runs.reduce((k, r) => k + (r.t?.length ?? 0), 0), 0) : 0), 0);

describe("the budgets of the whole deck", () => {
  test("one slide's speaker notes are cut at their cap, and all the notes of a deck at theirs", async () => {
    const one = await parseDeckPreview(deckOf({ slides: [title("a")], notes: { 0: "n".repeat(DECK_MAX_NOTE_CHARS * 2) } }), "a.pptx");
    expect(one.slides[0].notes!.length).toBeLessThanOrEqual(DECK_MAX_NOTE_CHARS);
    expect(one.slides[0].notes!.length).toBeGreaterThan(DECK_MAX_NOTE_CHARS - 10);
    const slides = 40;
    const notes = Object.fromEntries(Array.from({ length: slides }, (_, i) => [i, "n".repeat(DECK_MAX_NOTE_CHARS - 1_000)]));
    const many = await parseDeckPreview(deckOf({ slides: Array.from({ length: slides }, () => title("a")), notes }), "a.pptx");
    const total = many.slides.reduce((n, s) => n + (s.notes?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(DECK_MAX_NOTES_TOTAL);
    expect(total).toBeGreaterThan(DECK_MAX_NOTES_TOTAL / 2);
    expect(many.slides.some((s) => !s.notes)).toBe(true);
  });

  test("a deck with more layouts than are read shows none of the rest, and says so", async () => {
    const count = DECK_MAX_LAYOUTS + 5;
    const own = Object.fromEntries(Array.from({ length: count }, (_, i) => [i, layoutOf(sp({ name: `L${i}`, box: [1, 1, 10, 10], geom: "rect", fill: `<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>` }))]));
    const d = await parseDeckPreview(deckOf({ slides: Array.from({ length: count }, () => title("x")), layoutOf: own }), "a.pptx");
    expect(d.slides).toHaveLength(count);
    expect(d.layers.length).toBeLessThanOrEqual(DECK_MAX_LAYOUTS + 1);
    expect(d.slides.slice(DECK_MAX_LAYOUTS).every((s) => s.layers.length === 0)).toBe(true);
    expect(d.slides.slice(0, DECK_MAX_LAYOUTS).every((s) => s.layers.length > 0)).toBe(true);
    expect(d.cut).toBe(true);
  });

  test("a deck with more masters than are read shows none of the rest, and says so", async () => {
    const count = DECK_MAX_MASTERS + 3;
    const decor = (i: number) => masterOf(sp({ name: `M${i}`, box: [1, 1, 10, 10], geom: "rect", fill: `<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>` }));
    const own = Object.fromEntries(Array.from({ length: count }, (_, i) => [i, layoutOf()]));
    const masters = Object.fromEntries(Array.from({ length: count }, (_, i) => [i, decor(i)]));
    const d = await parseDeckPreview(deckOf({ slides: Array.from({ length: count }, () => title("x")), layoutOf: own, masterOf: masters }), "a.pptx");
    expect(d.slides).toHaveLength(count);
    expect(d.slides.slice(0, DECK_MAX_MASTERS).every((s) => s.layers.length > 0)).toBe(true);
    expect(d.slides.slice(DECK_MAX_MASTERS).every((s) => s.layers.length === 0)).toBe(true);
    expect(d.cut).toBe(true);
  });

  test("the span of a cell is clamped to the columns that are left", async () => {
    const d = await parseDeckPreview(deckOf({ slides: [table([0, 0, 100, 100], [10, 10], [tr([tc("a", 'gridSpan="100000"'), tc("b")])])] }), "a.pptx");
    const t = d.slides[0].shapes[0];
    expect(t.k === "tbl" && t.rows[0].cells[0].span).toBe(2);
    const wide = await parseDeckPreview(deckOf({ slides: [table([0, 0, 100, 100], Array.from({ length: DECK_MAX_COLS + 5 }, () => 1), [tr([tc("a", 'gridSpan="1000000"')])])] }), "a.pptx");
    const w = wide.slides[0].shapes[0];
    expect(w.k === "tbl" && w.rows[0].cells[0].span).toBeLessThanOrEqual(DECK_MAX_COLS);
  });

  test("the text of a deck is cut at its cap: the shape that runs out is left out whole, and the deck says so", async () => {
    // A shape holds what fits its own cap (190,000 characters in two runs), so the deck's cap is reached by many of them.
    const each = DECK_MAX_RUN_CHARS + 90_000;
    const shape = () => sp({ txBox: true, box: [0, 0, 1, 1], paras: para(run("x".repeat(DECK_MAX_RUN_CHARS)) + run("y".repeat(90_000), 'b="1"')) });
    const d = await parseDeckPreview(deckOf({ slides: [Array.from({ length: Math.ceil(DECK_MAX_CHARS / each) + 2 }, shape).join("")] }), "a.pptx");
    expect(textOf(d)).toBeLessThanOrEqual(DECK_MAX_CHARS);
    expect(textOf(d)).toBeGreaterThan(DECK_MAX_CHARS - each);
    expect(d.cut).toBe(true);
  });

  test("a deck whose text is spent in its first slide keeps no later slide and says that slides are missing, and a deck cut inside a slide does not", async () => {
    const each = DECK_MAX_RUN_CHARS + 90_000;
    const shape = () => sp({ txBox: true, box: [0, 0, 1, 1], paras: para(run("x".repeat(DECK_MAX_RUN_CHARS)) + run("y".repeat(90_000), 'b="1"')) });
    const heavy = Array.from({ length: Math.ceil(DECK_MAX_CHARS / each) + 2 }, shape).join("");
    const late = sp({ txBox: true, box: [0, 0, 1, 1], paras: para(run("late")) });
    const d = await parseDeckPreview(deckOf({ slides: [heavy, late, late] }), "a.pptx");
    expect(d.slides).toHaveLength(1);
    expect(d.cut).toBe(true);
    expect(d.stopped).toBe(true);
    const inside = await parseDeckPreview(deckOf({ slides: [heavy] }), "a.pptx");
    expect(inside.cut).toBe(true);
    expect(inside.stopped).toBeUndefined();
  });

  test("the paragraphs of a deck are cut at their cap, and the runs", async () => {
    const shapes = 50;
    const empty = (n: number) => sp({ txBox: true, box: [0, 0, 1, 1], paras: "<a:p/>".repeat(n) });
    const slides = Math.ceil(DECK_MAX_PARAS / (shapes * 500)) + 2;
    const deck = await parseDeckPreview(deckOf({ slides: Array.from({ length: slides }, () => Array.from({ length: shapes }, () => empty(500)).join("")) }), "a.pptx");
    const paras = deck.slides.reduce((n, s) => n + s.shapes.reduce((m, x) => m + (x.k === "sp" ? (x.text?.paras.length ?? 0) : 0), 0), 0);
    expect(paras).toBeLessThanOrEqual(DECK_MAX_PARAS);
    expect(deck.cut).toBe(true);
    const perSlide = 50_000;
    const manyRuns = (n: number) => para(Array.from({ length: 1000 }, () => "<a:r><a:t>x</a:t></a:r>").join("")).repeat(n / 1000);
    const slideCount = Math.ceil(DECK_MAX_RUNS / perSlide) + 2;
    const d = await parseDeckPreview(deckOf({ slides: Array.from({ length: slideCount }, () => sp({ txBox: true, box: [0, 0, 1, 1], paras: manyRuns(perSlide) })) }), "a.pptx");
    const runsRead = d.slides.reduce((n, s) => n + s.shapes.reduce((m, x) => m + (x.k === "sp" ? (x.text?.paras ?? []).reduce((k, p) => k + p.runs.length, 0) : 0), 0), 0);
    expect(runsRead).toBeLessThanOrEqual(DECK_MAX_RUNS);
    expect(d.cut).toBe(true);
  }, 60_000);
});
