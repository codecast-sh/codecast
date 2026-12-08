import { describe, expect, test } from "bun:test";
import { mask, maskForms } from "./mask.js";

describe("multi-line secrets", () => {
  test("each line of a multi-line secret is masked on its own, since a log is masked a line at a time", () => {
    const value = "first line of the value\nsecond-part-of-it-1234\n  third part, indented\nok";
    const forms = maskForms({ MULTI: value });
    expect(mask("printed: second-part-of-it-1234", forms)).toBe("printed: ***");
    expect(mask("third part, indented and more", forms)).toBe("*** and more");
    // A line too short to mask safely is left alone, as any short secret is.
    expect(mask("ok", forms)).toBe("ok");
  });
});
