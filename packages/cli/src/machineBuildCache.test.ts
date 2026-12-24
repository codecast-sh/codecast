import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compileInvocations, helperBuildKey, reuseOrCompileHelper } from "../scripts/build-with-native.js";
import { helperCacheDir } from "../scripts/computer-helper-release.js";

// Here rather than under src/computer/, which the default test lane skips: this tests scripts/build-with-native.ts and
// scripts/machine-build-cache.ts, whose edits would not otherwise run it.
describe("reusing the cast computer helper binary this machine compiled from the same sources", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "helper-cache-test-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const sources = () => {
    const src = tmp();
    fs.mkdirSync(path.join(src, "Sources/Core"), { recursive: true });
    fs.writeFileSync(path.join(src, "Package.swift"), "// package");
    fs.writeFileSync(path.join(src, "Sources/Core/A.swift"), "let a = 1");
    return src;
  };

  test("the key follows the sources' contents and the toolchain, and ignores the build directories", () => {
    const src = sources();
    const key = helperBuildKey(src, "swift 6.2\nrelease --arch arm64 --arch x86_64");
    fs.mkdirSync(path.join(src, ".build"), { recursive: true });
    fs.writeFileSync(path.join(src, ".build/junk.o"), "x");
    fs.mkdirSync(path.join(src, ".swiftpm"), { recursive: true });
    fs.writeFileSync(path.join(src, ".swiftpm/state"), "y");
    expect(helperBuildKey(src, "swift 6.2\nrelease --arch arm64 --arch x86_64")).toBe(key);

    // The same files elsewhere (each cut checks out to a new directory) give the same key.
    const moved = tmp();
    fs.cpSync(src, moved, { recursive: true });
    expect(helperBuildKey(moved, "swift 6.2\nrelease --arch arm64 --arch x86_64")).toBe(key);

    expect(helperBuildKey(src, "swift 6.3\nrelease --arch arm64 --arch x86_64")).not.toBe(key);
    expect(helperBuildKey(src, "swift 6.2\ndebug ")).not.toBe(key);
    fs.writeFileSync(path.join(src, "Sources/Core/A.swift"), "let a = 2");
    expect(helperBuildKey(src, "swift 6.2\nrelease --arch arm64 --arch x86_64")).not.toBe(key);
    fs.writeFileSync(path.join(src, "Sources/Core/A.swift"), "let a = 1");
    fs.renameSync(path.join(src, "Sources/Core/A.swift"), path.join(src, "Sources/Core/B.swift"));
    expect(helperBuildKey(src, "swift 6.2\nrelease --arch arm64 --arch x86_64")).not.toBe(key);
  });

  test("compiles once per key, then hands back the kept binary", () => {
    const cache = tmp();
    const out = tmp();
    let compiles = 0;
    const compile = () => {
      compiles++;
      const bin = path.join(out, `bin-${compiles}`);
      fs.writeFileSync(bin, `binary ${compiles}`);
      return bin;
    };
    const first = reuseOrCompileHelper(cache, "k1", compile);
    expect(fs.readFileSync(first, "utf8")).toBe("binary 1");
    const again = reuseOrCompileHelper(cache, "k1", compile);
    expect(compiles).toBe(1);
    expect(fs.readFileSync(again, "utf8")).toBe("binary 1");
    expect(fs.readFileSync(reuseOrCompileHelper(cache, "k2", compile), "utf8")).toBe("binary 2");
    expect(compiles).toBe(2);
  });

  test("keeps the three newest keys", () => {
    const cache = tmp();
    const out = tmp();
    for (const [i, key] of ["a", "b", "c", "d"].entries()) {
      reuseOrCompileHelper(cache, key, () => {
        const bin = path.join(out, key);
        fs.writeFileSync(bin, key);
        return bin;
      });
      const at = new Date(Date.now() - (10 - i) * 60_000);
      fs.utimesSync(path.join(cache, key), at, at);
    }
    expect(fs.readdirSync(cache).sort()).toEqual(["b", "c", "d"]);
  });

  test("a key reused since is kept over newer ones compiled since", () => {
    const cache = tmp();
    const out = tmp();
    const compileAs = (key: string) => () => {
      const bin = path.join(out, key);
      fs.writeFileSync(bin, key);
      return bin;
    };
    for (const [i, key] of ["a", "b", "c"].entries()) {
      reuseOrCompileHelper(cache, key, compileAs(key));
      const at = new Date(Date.now() - (10 - i) * 60_000);
      fs.utimesSync(path.join(cache, key), at, at);
    }
    reuseOrCompileHelper(cache, "a", () => { throw new Error("a is kept: no compile"); });
    reuseOrCompileHelper(cache, "d", compileAs("d"));
    expect(fs.readdirSync(cache).sort()).toEqual(["a", "c", "d"]);
  });

  test("a cache it cannot write still returns the fresh binary", () => {
    const out = tmp();
    const blocker = path.join(tmp(), "a-file");
    fs.writeFileSync(blocker, "not a directory");
    const bin = path.join(out, "bin");
    fs.writeFileSync(bin, "fresh");
    expect(reuseOrCompileHelper(blocker, "k", () => bin)).toBe(bin);
  });

  test("the cache lives in the account's cache directory, or where CODECAST_HELPER_CACHE says", () => {
    expect(helperCacheDir({ CODECAST_HELPER_CACHE: "/x/y" })).toBe("/x/y");
    if (process.platform === "darwin") expect(helperCacheDir({})).toEndWith("/codecast-computer-helper");
  });
});

test("both Darwin compiles share flags but write distinct binaries", () => {
  const arm = ["src/main.ts", "--compile", "--target=bun-darwin-arm64", "--minify", "--outfile=out/arm"];
  const pair = "--also-darwin-x64=out/x64";
  expect(compileInvocations(arm)).toEqual([arm]);
  expect(compileInvocations([...arm, pair])).toEqual([
    arm, ["src/main.ts", "--compile", "--target=bun-darwin-x64", "--minify", "--outfile=out/x64"],
  ]);
  expect(() => compileInvocations([...arm, "--also-darwin-x64=out/arm"])).toThrow();
  expect(() => compileInvocations(["--compile", "--target=bun-linux-x64", "--outfile=out/linux", pair])).toThrow();
});

test("Linux and Windows share preparation without mixing Mac payloads or overwriting files", () => {
  const arm = ["src/main.ts", "--compile", "--target=bun-linux-arm64", "--minify", "--outfile=out/arm"];
  const linux = "--also-linux-x64=out/linux";
  const windows = "--also-windows-x64=out/windows.exe";
  expect(compileInvocations([...arm, linux, windows])).toEqual([
    arm,
    ["src/main.ts", "--compile", "--target=bun-linux-x64", "--minify", "--outfile=out/linux"],
    ["src/main.ts", "--compile", "--target=bun-windows-x64", "--minify", "--outfile=out/windows.exe"],
  ]);
  expect(() => compileInvocations([...arm, linux, "--also-windows-x64=out/./linux"])).toThrow();
  expect(() => compileInvocations([...arm, linux, "--also-linux-x64=out/other"])).toThrow();
  expect(() => compileInvocations([...arm, "--also-darwin-x64=out/mac"])).toThrow();
});
