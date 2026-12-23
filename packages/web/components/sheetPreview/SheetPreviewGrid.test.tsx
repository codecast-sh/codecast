import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SheetPreviewGrid } from "./SheetPreviewGrid";
import { rangeOf, rangeText } from "./selection";
import type { SheetPreviewTab } from "./parse";

const tab = (over: Partial<SheetPreviewTab> = {}): SheetPreviewTab => ({
  name: "Data",
  rows: [["id", "name"], ["1", "Ann"], ["2", "Bo"]],
  totalRows: 3,
  totalCols: 2,
  ...over,
});
const html = (t: SheetPreviewTab) => renderToStaticMarkup(<SheetPreviewGrid tab={t} height={300} />);

describe("SheetPreviewGrid", () => {
  test("draws the column letters, the row numbers and every cell", () => {
    const out = html(tab());
    expect(out).toContain(">A<");
    expect(out).toContain(">B<");
    expect(out).toContain(">Ann<");
    expect(out).toContain('data-r="3"');
  });

  test("only the rows near the viewport are in the document", () => {
    const rows = Array.from({ length: 5_000 }, (_, i) => [`row${i + 1}`]);
    const out = html(tab({ rows, totalRows: 5_000, totalCols: 1 }));
    expect(out).toContain(">row1<");
    expect(out).toContain(">row20<");
    expect(out).not.toContain(">row4000<");
    expect((out.match(/<tr/g) ?? []).length).toBeLessThan(60);
  });

  test("a cell's text is text: markup in a file is shown, never run", () => {
    const out = html(tab({ rows: [['<img src=x onerror="alert(1)">', "<script>1</script>"]], totalRows: 1, totalCols: 2 }));
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
    expect(out).toContain("&lt;img src=x");
  });

  test("a link opens in a new tab without handing the page over; a cell with no link is not one", () => {
    const out = html(tab({ rows: [["site", "plain"]], totalRows: 1, totalCols: 2, links: [{ col: 1, row: 1, href: "https://example.com/x" }] }));
    expect(out).toContain('<a href="https://example.com/x" target="_blank" rel="noopener noreferrer nofollow">site</a>');
    expect(out.match(/<a /g)?.length).toBe(1);
  });

  test("the letter of a frozen column is drawn over the letters that scroll under it", async () => {
    const css = await Bun.file(new URL("./sheetPreview.css", import.meta.url)).text();
    // The rules that match a cell with these classes, in the order the browser weighs them: more classes first, then the later one.
    const layer = (...classes: string[]) => {
      const rules = [...css.matchAll(/^\.sheet-preview-table (\.[\w.-]+) \{[^}]*z-index: (\d+)/gm)].map((m) => ({ names: m[1].slice(1).split("."), z: Number(m[2]) }));
      return rules.filter((r) => r.names.every((n) => classes.includes(n))).reduce((won, r) => (r.names.length >= won.names.length ? r : won), { names: [] as string[], z: 0 }).z;
    };
    expect(layer("sp-head", "sp-frozen-col")).toBeGreaterThan(layer("sp-head"));
    expect(layer("sp-head")).toBeGreaterThan(layer("sp-frozen-col"));
    expect(layer("sp-frozen-row", "sp-frozen-col")).toBeGreaterThan(layer("sp-frozen-row"));
    // The grid puts both classes on such a letter.
    expect(html(tab({ frozen: { rows: 0, cols: 1 } }))).toContain('class="sp-head sp-frozen-col');
  });

  test("the file's frozen header row and its cell styles are drawn", () => {
    const out = html(tab({ frozen: { rows: 1, cols: 1 }, looks: [{ b: true, al: "center" }], lookRows: [Uint16Array.of(1, 0)] }));
    expect(out).toContain("sp-frozen-row");
    expect(out).toContain("sp-frozen-col");
    expect(out).toContain("font-weight:600");
    expect(out).toContain("text-align:center");
  });

  test("a long cell holds a short stretch of text in the document, since the rest could never be seen", () => {
    const out = html(tab({ rows: [["x".repeat(5_000)]], totalRows: 1, totalCols: 1 }));
    expect(out.length).toBeLessThan(5_000);
    expect(out).toContain("x".repeat(200));
    expect(out).not.toContain("x".repeat(500));
  });

  test("numbers align right, text left", () => {
    const out = html(tab({ rows: [["12.5%", "abc"]], totalRows: 1, totalCols: 2 }));
    expect(out).toMatch(/text-align:right[^>]*>12\.5%/);
    expect(out).toMatch(/text-align:left[^>]*>abc/);
  });
});

describe("copying a selection", () => {
  const rows = [["a", "b", "c"], ["d", "e"], ["g", "h", "i"]];
  test("a dragged range reads in the same order from any corner", () => {
    expect(rangeOf({ a: { r: 3, c: 3 }, b: { r: 1, c: 2 } })).toEqual({ r0: 1, r1: 3, c0: 2, c1: 3 });
  });
  test("tab-separated, a short row as empty cells, a cell with a tab or newline quoted", () => {
    expect(rangeText(rows, { r0: 1, r1: 3, c0: 2, c1: 3 })).toBe("b\tc\ne\t\nh\ti");
    expect(rangeText([['say "x"', "a\nb"]], { r0: 1, r1: 1, c0: 1, c1: 2 })).toBe('"say ""x"""\t"a\nb"');
  });
});
