import { describe, expect, test } from "bun:test";
import { CLAUDE_PROFILE_ICONS } from "./claudeProfileLook";
import {
  PROJECT_ICON_MAX_BYTES,
  firstProjectEmoji,
  isProjectEmoji,
  normalizeProjectIconInput,
  parseProjectIcon,
  projectIconImageProblem,
  serializeProjectIcon,
} from "./projectIcon";

const SID = "kg2a9z3x4c5v6b7n8m1q2w3e4r5t6y7u";

describe("parseProjectIcon and serializeProjectIcon", () => {
  test("every glyph of the profile icon set round-trips", () => {
    for (const icon of CLAUDE_PROFILE_ICONS) {
      expect(parseProjectIcon(`glyph:${icon}`)).toEqual({ kind: "glyph", icon });
      expect(serializeProjectIcon({ kind: "glyph", icon })).toBe(`glyph:${icon}`);
    }
  });

  test("an emoji and an uploaded image round-trip", () => {
    expect(parseProjectIcon("emoji:🚀")).toEqual({ kind: "emoji", emoji: "🚀" });
    expect(serializeProjectIcon({ kind: "emoji", emoji: "🚀" })).toBe("emoji:🚀");
    expect(parseProjectIcon(`img:${SID}`)).toEqual({ kind: "image", storageId: SID });
    expect(serializeProjectIcon({ kind: "image", storageId: SID })).toBe(`img:${SID}`);
  });

  test("anything absent, unknown or malformed reads as no icon", () => {
    for (const raw of [undefined, null, 5, "", "rocket", "glyph:", "glyph:nope", "glyph:Star", "emoji:", "emoji:abc", "emoji:🚀🚀🚀🚀🚀🚀🚀🚀🚀", "img:", "img:short", "img:../../etc/passwd", `img:${SID}/x`, "svg:<svg/>", "data:image/svg+xml;base64,AAAA", "https://x.test/a.png", ":x"]) {
      expect(parseProjectIcon(raw)).toBeNull();
    }
  });
});

describe("emoji", () => {
  test("a single emoji sequence is accepted, text and digits are not", () => {
    for (const e of ["🚀", "❤️", "👨‍👩‍👧", "🇬🇪", "👍🏽", "1️⃣", "⭐"]) expect(isProjectEmoji(e)).toBe(true);
    for (const e of ["a", "1", "#", "<", "🚀a", " 🚀", "", "<img>"]) expect(isProjectEmoji(e)).toBe(false);
  });

  test("a ZWJ family, a skin tone, a keycap, a country flag and the England flag are each one emoji", () => {
    const england = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
    const kiss = "\u{1f9d1}\u{1f3fb}\u200d\u2764\ufe0f\u200d\u{1f48b}\u200d\u{1f9d1}\u{1f3fc}";
    const blackCat = "\u{1f408}\u200d\u2b1b";
    const facingRight = "\u{1f6b6}\u200d\u27a1\ufe0f";
    const polarBear = "\u{1f43b}\u200d\u2744\ufe0f";
    for (const e of ["👨‍👩‍👧‍👦", "👍🏽", "1️⃣", "#️⃣", "🇬🇪", england, "🏳️‍🌈", kiss, blackCat, facingRight, polarBear]) {
      expect(isProjectEmoji(e)).toBe(true);
      expect(firstProjectEmoji(`go ${e} now`)).toBe(e);
    }
  });

  test("a run of symbols or hidden characters is not one emoji", () => {
    const hidden = String.fromCodePoint(0x1f680, 0xe0068, 0xe0069, 0xe007f);
    const openTags = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062);
    const tagsOnRocket = String.fromCodePoint(0x1f680, 0xe0067, 0xe0062, 0xe0065);
    // Symbols chained through joiners draw as a row: arrows never join, and no sequence has more than four elements.
    const joinedArrows = Array(8).fill("→").join("\u200d");
    const fiveJoined = Array(5).fill("\u{1f680}").join("\u200d");
    for (const e of ["→".repeat(16), "⬛".repeat(16), "🚀".repeat(8), hidden, openTags, tagsOnRocket, "🚀" + "\ufe0f".repeat(14), "🚀\u200d", "🚀\u200d\u200d🚀", "🚀🏽🏽", "1️⃣1️⃣", "🇬🇪🇬🇪", joinedArrows, fiveJoined]) {
      expect(isProjectEmoji(e)).toBe(false);
      expect(parseProjectIcon(`emoji:${e}`)).toBeNull();
      expect(() => normalizeProjectIconInput(`emoji:${e}`)).toThrow();
    }
  });

  test("the first emoji is taken out of what was typed or pasted, joiners kept whole", () => {
    expect(firstProjectEmoji("ship 🚀 it")).toBe("🚀");
    expect(firstProjectEmoji("👨‍👩‍👧 family")).toBe("👨‍👩‍👧");
    expect(firstProjectEmoji("🇬🇪🇬🇪")).toBe("🇬🇪");
    expect(firstProjectEmoji("just words 123")).toBeNull();
    expect(firstProjectEmoji("")).toBeNull();
  });
});

describe("normalizeProjectIconInput", () => {
  test("a blank clears, a valid icon is kept as written, a typo throws", () => {
    expect(normalizeProjectIconInput("")).toBeNull();
    expect(normalizeProjectIconInput("  ")).toBeNull();
    expect(normalizeProjectIconInput("glyph:flame")).toBe("glyph:flame");
    expect(normalizeProjectIconInput(" emoji:🔥 ")).toBe("emoji:🔥");
    expect(() => normalizeProjectIconInput("glyph:fire")).toThrow();
    expect(() => normalizeProjectIconInput("img:<script>")).toThrow();
  });
});

describe("projectIconImageProblem", () => {
  test("raster types under the cap pass", () => {
    for (const contentType of ["image/png", "image/jpeg", "image/webp", "image/gif", "IMAGE/PNG; charset=binary"]) {
      expect(projectIconImageProblem({ size: 1000, contentType })).toBeNull();
    }
    expect(projectIconImageProblem({ size: PROJECT_ICON_MAX_BYTES, contentType: "image/png" })).toBeNull();
  });

  test("SVG, other types, an empty or oversized file and a missing object are refused", () => {
    expect(projectIconImageProblem({ size: 100, contentType: "image/svg+xml" })).toMatch(/PNG, JPEG, WebP or GIF/);
    expect(projectIconImageProblem({ size: 100, contentType: "text/html" })).toMatch(/PNG, JPEG, WebP or GIF/);
    expect(projectIconImageProblem({ size: 100, contentType: null })).toMatch(/PNG, JPEG, WebP or GIF/);
    expect(projectIconImageProblem({ size: 0, contentType: "image/png" })).toMatch(/empty/);
    expect(projectIconImageProblem({ size: PROJECT_ICON_MAX_BYTES + 1, contentType: "image/png" })).toMatch(/256 KB/);
    expect(projectIconImageProblem(null)).toMatch(/gone/);
  });
});
