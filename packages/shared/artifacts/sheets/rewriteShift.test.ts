import { describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { shiftFormula, shiftFormulaBy } from "./rewrite";

// What each formula becomes when moved by (columns, rows): the sheet's fill and paste, and an imported shared formula's copies.
const MOVES: Array<[string, Array<[number, number, string]>]> = [
  ["=A1+B2", [[0, 0, "=A1+B2"], [0, 1, "=A2+B3"], [2, 0, "=C1+D2"], [1, 3, "=B4+C5"], [-1, 0, "=#REF!+A2"], [0, -1, "=#REF!+B1"], [-2, -2, "=#REF!+#REF!"], [16000, 0, "=WQK1+WQL2"], [0, 1048576, "=#REF!+#REF!"]]],
  ["=$A$1+A$1+$A1", [[0, 0, "=$A$1+A$1+$A1"], [0, 1, "=$A$1+A$1+$A2"], [2, 0, "=$A$1+C$1+$A1"], [1, 3, "=$A$1+B$1+$A4"], [-1, 0, "=$A$1+#REF!+$A1"], [0, -1, "=$A$1+A$1+#REF!"], [-2, -2, "=$A$1+#REF!+#REF!"], [16000, 0, "=$A$1+WQK$1+$A1"], [0, 1048576, "=$A$1+A$1+#REF!"]]],
  ["=SUM(A1:B5)", [[0, 0, "=SUM(A1:B5)"], [0, 1, "=SUM(A2:B6)"], [2, 0, "=SUM(C1:D5)"], [1, 3, "=SUM(B4:C8)"], [-1, 0, "=SUM(#REF!)"], [0, -1, "=SUM(#REF!)"], [-2, -2, "=SUM(#REF!)"], [16000, 0, "=SUM(WQK1:WQL5)"], [0, 1048576, "=SUM(#REF!)"]]],
  ["=SUM($A$1:B5)", [[0, 0, "=SUM($A$1:B5)"], [0, 1, "=SUM($A$1:B6)"], [2, 0, "=SUM($A$1:D5)"], [1, 3, "=SUM($A$1:C8)"], [-1, 0, "=SUM($A$1:A5)"], [0, -1, "=SUM($A$1:B4)"], [-2, -2, "=SUM(#REF!)"], [16000, 0, "=SUM($A$1:WQL5)"], [0, 1048576, "=SUM(#REF!)"]]],
  ["='Sheet 1'!A1*2", [[0, 0, "='Sheet 1'!A1*2"], [0, 1, "='Sheet 1'!A2*2"], [2, 0, "='Sheet 1'!C1*2"], [1, 3, "='Sheet 1'!B4*2"], [-1, 0, "=#REF!*2"], [0, -1, "=#REF!*2"], [-2, -2, "=#REF!*2"], [16000, 0, "='Sheet 1'!WQK1*2"], [0, 1048576, "=#REF!*2"]]],
  ["=Sheet2!B$3+$C4", [[0, 0, "=Sheet2!B$3+$C4"], [0, 1, "=Sheet2!B$3+$C5"], [2, 0, "=Sheet2!D$3+$C4"], [1, 3, "=Sheet2!C$3+$C7"], [-1, 0, "=Sheet2!A$3+$C4"], [0, -1, "=Sheet2!B$3+$C3"], [-2, -2, "=#REF!+$C2"], [16000, 0, "=Sheet2!WQL$3+$C4"], [0, 1048576, "=Sheet2!B$3+#REF!"]]],
  ["=SUM(A:A)", [[0, 0, "=SUM(A:A)"], [0, 1, "=SUM(A:A)"], [2, 0, "=SUM(C:C)"], [1, 3, "=SUM(B:B)"], [-1, 0, "=SUM(#REF!)"], [0, -1, "=SUM(A:A)"], [-2, -2, "=SUM(#REF!)"], [16000, 0, "=SUM(WQK:WQK)"], [0, 1048576, "=SUM(A:A)"]]],
  ["=SUM($A:B)", [[0, 0, "=SUM($A:B)"], [0, 1, "=SUM($A:B)"], [2, 0, "=SUM($A:D)"], [1, 3, "=SUM($A:C)"], [-1, 0, "=SUM($A:A)"], [0, -1, "=SUM($A:B)"], [-2, -2, "=SUM(#REF!)"], [16000, 0, "=SUM($A:WQL)"], [0, 1048576, "=SUM($A:B)"]]],
  ["=SUM(1:2)", [[0, 0, "=SUM(1:2)"], [0, 1, "=SUM(2:3)"], [2, 0, "=SUM(1:2)"], [1, 3, "=SUM(4:5)"], [-1, 0, "=SUM(1:2)"], [0, -1, "=SUM(#REF!)"], [-2, -2, "=SUM(#REF!)"], [16000, 0, "=SUM(1:2)"], [0, 1048576, "=SUM(#REF!)"]]],
  ["=SUM($1:3)", [[0, 0, "=SUM($1:3)"], [0, 1, "=SUM($1:4)"], [2, 0, "=SUM($1:3)"], [1, 3, "=SUM($1:6)"], [-1, 0, "=SUM($1:3)"], [0, -1, "=SUM($1:2)"], [-2, -2, "=SUM($1:1)"], [16000, 0, "=SUM($1:3)"], [0, 1048576, "=SUM(#REF!)"]]],
  ["=A1#", [[0, 0, "=A1#"], [0, 1, "=A2#"], [2, 0, "=C1#"], [1, 3, "=B4#"], [-1, 0, "=#REF!"], [0, -1, "=#REF!"], [-2, -2, "=#REF!"], [16000, 0, "=WQK1#"], [0, 1048576, "=#REF!"]]],
  ["=IF(A1>0,\"x\",\"y\")", [[0, 0, "=IF(A1>0,\"x\",\"y\")"], [0, 1, "=IF(A2>0,\"x\",\"y\")"], [2, 0, "=IF(C1>0,\"x\",\"y\")"], [1, 3, "=IF(B4>0,\"x\",\"y\")"], [-1, 0, "=IF(#REF!>0,\"x\",\"y\")"], [0, -1, "=IF(#REF!>0,\"x\",\"y\")"], [-2, -2, "=IF(#REF!>0,\"x\",\"y\")"], [16000, 0, "=IF(WQK1>0,\"x\",\"y\")"], [0, 1048576, "=IF(#REF!>0,\"x\",\"y\")"]]],
  ["=\"A1\"&A1", [[0, 0, "=\"A1\"&A1"], [0, 1, "=\"A1\"&A2"], [2, 0, "=\"A1\"&C1"], [1, 3, "=\"A1\"&B4"], [-1, 0, "=\"A1\"&#REF!"], [0, -1, "=\"A1\"&#REF!"], [-2, -2, "=\"A1\"&#REF!"], [16000, 0, "=\"A1\"&WQK1"], [0, 1048576, "=\"A1\"&#REF!"]]],
  ["=XLOOKUP(A1,B:B,C:C)", [[0, 0, "=XLOOKUP(A1,B:B,C:C)"], [0, 1, "=XLOOKUP(A2,B:B,C:C)"], [2, 0, "=XLOOKUP(C1,D:D,E:E)"], [1, 3, "=XLOOKUP(B4,C:C,D:D)"], [-1, 0, "=XLOOKUP(#REF!,A:A,B:B)"], [0, -1, "=XLOOKUP(#REF!,B:B,C:C)"], [-2, -2, "=XLOOKUP(#REF!,#REF!,A:A)"], [16000, 0, "=XLOOKUP(WQK1,WQL:WQL,WQM:WQM)"], [0, 1048576, "=XLOOKUP(#REF!,B:B,C:C)"]]],
  ["=1+1", [[0, 0, "=1+1"], [0, 1, "=1+1"], [2, 0, "=1+1"], [1, 3, "=1+1"], [-1, 0, "=1+1"], [0, -1, "=1+1"], [-2, -2, "=1+1"], [16000, 0, "=1+1"], [0, 1048576, "=1+1"]]],
  ["=A1", [[0, 0, "=A1"], [0, 1, "=A2"], [2, 0, "=C1"], [1, 3, "=B4"], [-1, 0, "=#REF!"], [0, -1, "=#REF!"], [-2, -2, "=#REF!"], [16000, 0, "=WQK1"], [0, 1048576, "=#REF!"]]],
  ["A1+1", [[0, 0, "A1+1"], [0, 1, "A1+1"], [2, 0, "A1+1"], [1, 3, "A1+1"], [-1, 0, "A1+1"], [0, -1, "A1+1"], [-2, -2, "A1+1"], [16000, 0, "A1+1"], [0, 1048576, "A1+1"]]],
  ["=SUM(A1:", [[0, 0, "=SUM(A1:"], [0, 1, "=SUM(A2:"], [2, 0, "=SUM(C1:"], [1, 3, "=SUM(B4:"], [-1, 0, "=SUM(#REF!:"], [0, -1, "=SUM(#REF!:"], [-2, -2, "=SUM(#REF!:"], [16000, 0, "=SUM(WQK1:"], [0, 1048576, "=SUM(#REF!:"]]],
  ["='It''s'!A1", [[0, 0, "='It''s'!A1"], [0, 1, "='It''s'!A2"], [2, 0, "='It''s'!C1"], [1, 3, "='It''s'!B4"], [-1, 0, "=#REF!"], [0, -1, "=#REF!"], [-2, -2, "=#REF!"], [16000, 0, "='It''s'!WQK1"], [0, 1048576, "=#REF!"]]],
  ["=A1:A3+B2:B2", [[0, 0, "=A1:A3+B2:B2"], [0, 1, "=A2:A4+B3:B3"], [2, 0, "=C1:C3+D2:D2"], [1, 3, "=B4:B6+C5:C5"], [-1, 0, "=#REF!+A2:A2"], [0, -1, "=#REF!+B1:B1"], [-2, -2, "=#REF!+#REF!"], [16000, 0, "=WQK1:WQK3+WQL2:WQL2"], [0, 1048576, "=#REF!+#REF!"]]],
  ["=XFD1048576", [[0, 0, "=XFD1048576"], [0, 1, "=XFD1048576"], [2, 0, "=XFD1048576"], [1, 3, "=XFD1048576"], [-1, 0, "=XFD1048576"], [0, -1, "=XFD1048576"], [-2, -2, "=XFD1048576"], [16000, 0, "=XFD1048576"], [0, 1048576, "=XFD1048576"]]],
  ["=A1+#REF!", [[0, 0, "=A1+#REF!"], [0, 1, "=A2+#REF!"], [2, 0, "=C1+#REF!"], [1, 3, "=B4+#REF!"], [-1, 0, "=#REF!+#REF!"], [0, -1, "=#REF!+#REF!"], [-2, -2, "=#REF!+#REF!"], [16000, 0, "=WQK1+#REF!"], [0, 1048576, "=#REF!+#REF!"]]],
];

describe("moving a formula", () => {
  test.each(MOVES)("%s", (formula, moves) => {
    const move = shiftFormulaBy(formula);
    for (const [dCol, dRow, shown] of moves) {
      expect(shiftFormula(formula, dCol, dRow)).toBe(shown);
      expect(move(dCol, dRow)).toBe(shown);
    }
  });

  // What a read does is counted: the one-argument slices of a long formula are the tokenizer cutting what is left
  // of it at each token, so reading it once is about as many as it has tokens and reading it a hundred times is a hundred times that.
  const long = "=" + "B1+".repeat(1_000) + "B1";
  const longSlices = (run: () => void): number => {
    let n = 0;
    const real = String.prototype.slice;
    String.prototype.slice = function (this: string, ...args: [number?, number?]) {
      if (args.length === 1 && this.length >= 1_000) n++;
      return real.apply(this, args);
    } as typeof String.prototype.slice;
    try {
      run();
    } finally {
      String.prototype.slice = real;
    }
    return n;
  };

  test("a formula moved to a hundred places is read once", () => {
    const once = longSlices(() => shiftFormula(long, 0, 1));
    const many = longSlices(() => {
      const move = shiftFormulaBy(long);
      for (let row = 1; row <= 100; row++) move(0, row);
    });
    expect(once).toBeGreaterThan(1_000);
    expect(many).toBeLessThan(once + 200);
  });

  test("each moved formula is one flat string, not a rope of its pieces", () => {
    // A string built by adding is a rope with a cell for every piece, until something reads it whole; a file keeps thousands of them.
    const move = shiftFormulaBy(long);
    const kept: string[] = [];
    Bun.gc(true);
    const before = heapStats().objectCount;
    for (let row = 1; row <= 200; row++) kept.push(move(0, row));
    Bun.gc(true);
    const made = heapStats().objectCount - before;
    expect(kept).toHaveLength(200);
    // 200 strings are about 200 cells; as ropes of 2,000 pieces each they are hundreds of thousands.
    expect(made).toBeLessThan(5_000);
  });

  test("a moved formula is the same text for every place, and a place it cannot reach reads #REF!", () => {
    const move = shiftFormulaBy("=A1+B2");
    expect(move(0, 1)).toBe("=A2+B3");
    expect(move(0, 2)).toBe("=A3+B4");
    expect(move(0, 0)).toBe("=A1+B2");
    expect(move(-1, 0)).toBe("=#REF!+A2");
  });
});
