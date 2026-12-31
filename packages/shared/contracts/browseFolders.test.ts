import { describe, expect, test } from "bun:test";
import { BROWSE_PATH_MAX, BROWSE_QUERY_MAX, parseBrowseFoldersArgs, readBrowseFound, readBrowseListing } from "./browseFolders";
import { DAEMON_COMMANDS } from "./daemonCommands";

describe("parseBrowseFoldersArgs", () => {
  test("the two shapes parse, from a string or an object", () => {
    expect(parseBrowseFoldersArgs('{"op":"dirs","folder":"~/src"}')).toEqual({ op: "dirs", folder: "~/src" });
    expect(parseBrowseFoldersArgs({ op: "dirs", folder: "/a", hidden: true })).toEqual({ op: "dirs", folder: "/a", hidden: true });
    expect(parseBrowseFoldersArgs('{"op":"find","q":"co"}')).toEqual({ op: "find", q: "co" });
  });
  test("anything else is refused", () => {
    const bad: unknown[] = [
      undefined, null, "", "not json", "[]", "3", [], 7,
      {}, { op: "mkdir", folder: "/a" }, { op: "files", path: "/a" }, { op: "dirs" }, { op: "find" },
      { op: "dirs", folder: "" }, { op: "dirs", folder: 4 }, { op: "find", q: "" }, { op: "find", q: ["a"] },
      { op: "dirs", folder: "/a", hidden: false }, { op: "dirs", folder: "/a", hidden: "1" },
      { op: "dirs", folder: "/a", extra: 1 }, { op: "find", q: "a", folder: "/a" }, { op: "dirs", path: "/a" }, { op: "dirs", folder: "/a", q: "a" },
      { op: "dirs", folder: "/a\0b" }, { op: "dirs", folder: "/" + "a".repeat(BROWSE_PATH_MAX) },
      { op: "find", q: "a".repeat(BROWSE_QUERY_MAX + 1) },
    ];
    for (const v of bad) expect(parseBrowseFoldersArgs(typeof v === "object" && v !== null ? JSON.stringify(v) : v), JSON.stringify(v)).toBeNull();
    for (const v of bad) expect(parseBrowseFoldersArgs(v), JSON.stringify(v)).toBeNull();
  });
  test("a string far beyond what two shapes need is refused unparsed", () => {
    expect(parseBrowseFoldersArgs(`{"op":"find","q":"a"}${" ".repeat(BROWSE_PATH_MAX + 100)}`)).toBeNull();
    expect(parseBrowseFoldersArgs(`{"op":"find","q":"a"}   `)).not.toBeNull();
  });
  test("the limits themselves are accepted", () => {
    expect(parseBrowseFoldersArgs({ op: "dirs", folder: "/".repeat(BROWSE_PATH_MAX) })).not.toBeNull();
    expect(parseBrowseFoldersArgs({ op: "find", q: "a".repeat(BROWSE_QUERY_MAX) })).not.toBeNull();
  });
  test("the command is a daemon command", () => {
    expect(DAEMON_COMMANDS).toContain("browse_folders");
  });
});

describe("answers", () => {
  const dir = { name: "a", path: "/h/a", repo: true };
  test("a listing and a find answer are checked and copied", () => {
    expect(readBrowseListing(JSON.stringify({ home: "/h", path: "/h", exists: true, dirs: [{ ...dir, checkout: "/h/b", stray: 1 }] }))).toEqual({ home: "/h", path: "/h", exists: true, dirs: [{ ...dir, checkout: "/h/b" }] });
    expect(readBrowseFound({ home: "/h", dirs: [dir] })).toEqual({ home: "/h", dirs: [dir] });
  });
  test("a wrong shape is not an answer", () => {
    expect(readBrowseListing("nope")).toBeNull();
    expect(readBrowseListing({ home: "/h", path: "/h", exists: "yes", dirs: [] })).toBeNull();
    expect(readBrowseListing({ home: "/h", path: "/h", exists: true, dirs: [{ name: "a" }] })).toBeNull();
    expect(readBrowseListing({ home: "/h", path: "/h", exists: true })).toBeNull();
    expect(readBrowseListing({ home: "/h", path: "/h", exists: true, dirs: [{ name: "a", path: "/h/a", repo: "yes" }] })).toBeNull();
    expect(readBrowseListing({ home: "/h", path: "/h", exists: true, dirs: [{ name: "a", path: "/h/a", repo: false, checkout: 3 }] })).toBeNull();
    expect(readBrowseListing({ home: 5, path: "/h", exists: true, dirs: [] })).toBeNull();
    expect(readBrowseListing({ path: "/h", exists: true, dirs: [] })).toBeNull();
    expect(readBrowseFound({ home: 5, dirs: [] })).toBeNull();
    expect(readBrowseFound({ dirs: [] })).toBeNull();
    expect(readBrowseFound(null)).toBeNull();
  });
});
