import { expect, test } from "bun:test";
import { parseDocPreview } from "../parse";
import { gradientPng, longDocx, richDocx } from "./sampleDoc";

test("the sample documents read, and the gradient is a PNG the reader knows", async () => {
  const rich = await parseDocPreview(richDocx(), "rich.docx");
  expect(rich.cut).toBe(false);
  expect(rich.images).toHaveLength(1);
  expect(rich.images[0]).toMatchObject({ type: "image/png", w: 240, h: 120 });
  expect(rich.notes).toHaveLength(2);
  expect(rich.blocks.map((b) => b.k)).toContain("table");
  expect(rich.blocks.map((b) => b.k)).toContain("box");
  expect(rich.blocks.map((b) => b.k)).toContain("pb");
  expect(gradientPng(8, 8).length).toBeGreaterThan(40);
  const long = await parseDocPreview(longDocx(200), "long.docx");
  expect(long.cut).toBe(false);
  expect(long.blocks.length).toBeGreaterThan(1000);
});
