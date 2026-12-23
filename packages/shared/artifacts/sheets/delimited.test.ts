import { describe, expect, test } from "bun:test";
import { detectSeparator, parseDelimited, parseTable } from "./delimited";

describe("separator detection", () => {
  test("a separator inside quotes is part of a value, not a column break", () => {
    expect(parseTable('"a, b, c";x\n1;2')).toEqual([["a, b, c", "x"], ["1", "2"]]);
    expect(parseTable('"a\tb",c\n1,2')).toEqual([["a\tb", "c"], ["1", "2"]]);
  });

  test("a sep= first line names the separator and is not data", () => {
    expect(parseTable("sep=;\na;b\n1;2")).toEqual([["a", "b"], ["1", "2"]]);
    expect(parseTable("sep=|\r\na|b\r\n1|2\r\n")).toEqual([["a", "b"], ["1", "2"]]);
    expect(detectSeparator("sep=;\na;b").start).toBe(6);
  });

  test("a quote opens a field only where a field starts", () => {
    expect(parseTable("Screen 24\";price;qty\nDell;1,5;2\n")).toEqual([["Screen 24\"", "price", "qty"], ["Dell", "1,5", "2"]]);
    expect(detectSeparator("Size 5\"\tprice").sep).toBe("\t");
    expect(detectSeparator("a;b;5\" x\n1,2,3").sep).toBe(";");
    expect(detectSeparator("it's;b\n1,2").sep).toBe(";");
    expect(detectSeparator("\"a\nx\";b;c\n1,2,3").sep).toBe(";");
    expect(detectSeparator("a;\"b,\"\"c,d\";e\n").sep).toBe(";");
    expect(detectSeparator("Sep=notes\na,b").start).toBe(0);
  });

  test("a quote that never closes ends the read at a bound, not at the end of the file", () => {
    const text = "a;\"" + "x,y,z\n".repeat(200_000);
    const t0 = performance.now();
    expect(detectSeparator(text).sep).toBe(";");
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("the plain cases still hold", () => {
    expect(parseTable("a\tb,c\n1\t2")).toEqual([["a", "b,c"], ["1", "2"]]);
    expect(parseTable("a;b\r\n1,5;2")).toEqual([["a", "b"], ["1,5", "2"]]);
    expect(parseTable("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("a capped read", () => {
  test("keeps the part that fits and counts the whole", () => {
    const text = Array.from({ length: 50 }, (_, r) => Array.from({ length: 20 }, (_, c) => `${r}.${c}`).join(",")).join("\n") + "\n\n\n";
    const cap = { rows: 5, cols: 3 } as { rows: number; cols: number; stats?: { rows: number; cols: number } };
    const rows = parseDelimited(text, ",", cap);
    expect(rows).toHaveLength(5);
    expect(rows[4]).toEqual(["4.0", "4.1", "4.2"]);
    // Trailing blank lines are not rows of the file.
    expect(cap.stats).toEqual({ rows: 50, cols: 20 });
  });

  test("a file of nothing but separators holds one row of cells, not millions of arrays", () => {
    const cap = { rows: 5, cols: 3 } as { rows: number; cols: number; stats?: { rows: number; cols: number } };
    const rows = parseDelimited(",".repeat(200_000), ",", cap);
    expect(rows).toEqual([["", "", ""]]);
    expect(cap.stats).toEqual({ rows: 0, cols: 0 });
  });

  test("a column counts when a field in it holds something, not when a line is padded out to it", () => {
    const cap = { rows: 5, cols: 3 } as { rows: number; cols: number; stats?: { rows: number; cols: number } };
    parseDelimited("a,b\n1,2,,,,,,,\n,,,,,,,,,,,,,,,,,\n", ",", cap);
    expect(cap.stats).toEqual({ rows: 2, cols: 2 });
    parseDelimited("a,b\n,,,,x\n", ",", cap);
    expect(cap.stats).toEqual({ rows: 2, cols: 5 });
  });

  test("with no cap the read is the one it always was", () => {
    expect(parseDelimited('a,"b,c"\n1,2\n', ",")).toEqual([["a", "b,c"], ["1", "2"]]);
  });
});
