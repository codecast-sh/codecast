import { expect, test } from "bun:test";
import { messageSeed } from "./messageSeed";

test("quotes every line of the message under a link back to it, leaving a blank line to type on", () => {
  const long = Array.from({ length: 120 }, (_, i) => `line ${i} of a 41-minute call summary`).join("\n");
  const seed = messageSeed(long, "https://codecast.sh/conversation/c1#msg-m1", "Deal assistant")!;
  expect(seed.startsWith("From [Deal assistant](https://codecast.sh/conversation/c1#msg-m1):\n> line 0")).toBe(true);
  expect(seed.endsWith("> line 119 of a 41-minute call summary\n\n")).toBe(true);
  expect(seed.split("\n").filter((l) => l.startsWith("> ")).length).toBe(120);
});

test("nothing to quote seeds nothing, and a title cannot break the link", () => {
  expect(messageSeed("  \n ", "https://x")).toBeNull();
  expect(messageSeed("hi", "https://x", "a [b]\nc")).toBe("From [a b c](https://x):\n> hi\n\n");
  expect(messageSeed("hi", "https://x")).toBe("From [a session](https://x):\n> hi\n\n");
});
