import { describe, expect, test } from "bun:test";
import { changedFields } from "../profileForm";

const row = { name: "Teammate", bio: "", title: "Dev", status: "available", timezone: "" };

describe("changedFields", () => {
  test("a form saved with only its bio edited sends the bio, and not the name it loaded with", () => {
    expect(changedFields({ ...row, bio: "new bio" }, row)).toEqual({ bio: "new bio" });
  });

  test("nothing edited sends nothing, and a cleared field is an edit", () => {
    expect(changedFields(row, row)).toEqual({});
    expect(changedFields({ ...row, title: "" }, row)).toEqual({ title: "" });
  });

  test("a field edited and put back is not sent", () => {
    expect(changedFields({ ...row, name: "Teammate" }, row)).toEqual({});
  });
});
