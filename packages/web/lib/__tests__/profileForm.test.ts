import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changedFields } from "../profileForm";

const loaded = { name: "Teammate", bio: "", title: "Dev", status: "available", timezone: "" };

describe("changedFields", () => {
  test("a form saved with only its bio edited sends the bio, and not the name it loaded with", () => {
    expect(changedFields({ ...loaded, bio: "new bio" }, loaded)).toEqual({ bio: "new bio" });
  });

  test("nothing edited sends nothing, and a cleared field is an edit", () => {
    expect(changedFields(loaded, loaded)).toEqual({});
    expect(changedFields({ ...loaded, title: "" }, loaded)).toEqual({ title: "" });
  });

  test("a field edited and put back is not sent", () => {
    expect(changedFields({ ...loaded, name: "Teammate" }, loaded)).toEqual({});
  });
});

describe("the profile page", () => {
  const page = readFileSync(join(import.meta.dir, "../../app/settings/profile/page.tsx"), "utf8");

  test("saves only what changed since it loaded, never every field", () => {
    expect(page).toContain("updateMyProfile(changed");
    expect(page).not.toMatch(/updateMyProfile\(\{[^}]*name: form\.name/s);
  });
});
