import { describe, expect, test } from "bun:test";
import { firstEmoji } from "./ReactionEmojiField";

describe("firstEmoji", () => {
  test("takes the emoji the OS picker typed", () => {
    expect(firstEmoji("✅")).toBe("✅");
    expect(firstEmoji("🚀")).toBe("🚀");
  });

  test("keeps a multi-codepoint emoji whole", () => {
    expect(firstEmoji("👍🏽")).toBe("👍🏽");
    expect(firstEmoji("👨‍👩‍👧")).toBe("👨‍👩‍👧");
    expect(firstEmoji("🇺🇸")).toBe("🇺🇸");
    expect(firstEmoji("1️⃣")).toBe("1️⃣");
  });

  test("waits while only text has landed", () => {
    expect(firstEmoji("")).toBeNull();
    expect(firstEmoji("ok")).toBeNull();
    expect(firstEmoji("ok ✅")).toBe("✅");
  });
});
