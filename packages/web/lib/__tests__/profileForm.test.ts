import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changedFields, profileChanges } from "../profileForm";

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

describe("profileChanges", () => {
  const form = { bio: "", title: "Dev", status: "available", timezone: "" };

  test("a name the server changed under the open form is not sent back when only the bio is saved", () => {
    // The form showed "Teammate"; hiding went off, the row says mia.cole and the untouched field followed it.
    expect(profileChanges({ ...form, bio: "new bio" }, form, "mia.cole", "mia.cole")).toEqual({ bio: "new bio" });
  });

  test("a name the person typed is sent, and one put back to the row's is not", () => {
    expect(profileChanges(form, form, "Mia Cole", "mia.cole")).toEqual({ name: "Mia Cole" });
    expect(profileChanges(form, form, "mia.cole", "mia.cole")).toEqual({});
  });
});

describe("the profile page", () => {
  const page = readFileSync(join(import.meta.dir, "../../app/settings/profile/page.tsx"), "utf8");

  test("saves only what changed since it loaded, never every field", () => {
    expect(page).toContain("updateMyProfile(changed");
    expect(page).not.toMatch(/updateMyProfile\(\{[^}]*name: form\.name/s);
  });
});
