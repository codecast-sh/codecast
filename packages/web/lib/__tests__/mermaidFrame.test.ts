import { expect, test } from "bun:test";
import { mermaidFrameDoc, mermaidFramePolicy } from "../mermaidFrame";

const directive = (name: string) => mermaidFramePolicy("https://app.test").split("; ").find((d) => d.startsWith(`${name} `));

test("the frame diagrams draw in loads no picture and opens no connection to another address", () => {
  expect(directive("default-src")).toBe("default-src 'none'");
  expect(directive("img-src")).toBe("img-src data:");
  expect(directive("connect-src")).toBeUndefined();
  expect(directive("script-src")).toBe("script-src https://app.test");
});

test("the frame starts with that policy and nothing else to load", () => {
  const doc = mermaidFrameDoc("https://app.test");
  expect(doc).toContain(`content="${mermaidFramePolicy("https://app.test")}"`);
  expect(doc).not.toMatch(/<(script|link|style|img)/);
});
