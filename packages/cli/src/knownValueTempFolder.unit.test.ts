import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isLargeFolder, isTempFolder, LARGE_DIR_BYTES, LARGE_DIR_ENTRIES } from "./knownValueFolders.js";

// Which folders a session's redaction never lists on the loop. Paths are invented.

const savedTmp = process.env.TMPDIR;
afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
});

describe("a temp folder", () => {
  test("os.tmpdir() by any spelling: as written, by real path, with a trailing slash", () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kv-tmp-")));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    try {
      expect(isTempFolder(real, real)).toBe(true);
      expect(isTempFolder(`${real}/`, real)).toBe(true);
      expect(isTempFolder(link, real)).toBe(true);
      expect(isTempFolder(real, link)).toBe(true);
      expect(isTempFolder(path.join(real, "inside"), real)).toBe(false);
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  test("a Mac's own temp folder by its path, with and without /private, whatever TMPDIR says", () => {
    for (const p of ["/var/folders/ab/cdef123/T", "/private/var/folders/ab/cdef123/T", "/var/folders/ab/cdef123/T/"]) {
      expect(isTempFolder(p, "/somewhere/else")).toBe(true);
    }
    expect(isTempFolder("/var/folders/ab/cdef123/T/project", "/somewhere/else")).toBe(false);
    expect(isTempFolder("/var/folders/ab/cdef123/C", "/somewhere/else")).toBe(false);
  });

  test("/tmp, /var/tmp and /private/tmp, with TMPDIR unset as well", () => {
    delete process.env.TMPDIR;
    expect(isTempFolder("/tmp")).toBe(true);
    expect(isTempFolder("/tmp/")).toBe(true);
    expect(isTempFolder("/private/tmp")).toBe(true);
    expect(isTempFolder("/var/tmp")).toBe(true);
    expect(isTempFolder("/home/someone/project")).toBe(false);
  });

  test("os.tmpdir() follows TMPDIR set after start", () => {
    process.env.TMPDIR = "/invented/temp/dir";
    expect(isTempFolder("/invented/temp/dir")).toBe(true);
  });
});

describe("a folder with very many entries", () => {
  test("by its size everywhere, and by its link count on macOS only", () => {
    expect(isLargeFolder({ size: LARGE_DIR_BYTES, nlink: 2 }, "linux")).toBe(true);
    expect(isLargeFolder({ size: LARGE_DIR_BYTES - 1, nlink: 2 }, "linux")).toBe(false);
    expect(isLargeFolder({ size: 4096, nlink: LARGE_DIR_ENTRIES }, "darwin")).toBe(true);
    expect(isLargeFolder({ size: 4096, nlink: LARGE_DIR_ENTRIES }, "linux")).toBe(false);
  });
});
