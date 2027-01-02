// A test file registers its tests with bun. One that only runs its checks as it loads has no report of its own, so
// after any other file in its CI job fails once, the second run cannot show it passed and the job stays red
// (tests-once-more.ts). One that runs them under `import.meta.main` checks nothing in CI at all. Both had landed here:
// eight such files, found 2027-01-02.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

/** Whether `source` calls test, it or describe (or a variant, `test.each`, or one held under a name) outside a comment line. */
export function registersTests(source: string): boolean {
  return source.split("\n").some((line) => !/^\s*(\/\/|\/?\*)/.test(line) && /(?<![\w.])(test|it|describe)((\.\w+)*\s*[(<`]|\.(skip|only)\b)/.test(line));
}

test("a file that only mentions a test, or runs its checks as it loads, registers none", () => {
  expect(registersTests(`// it (an arrow) moves\nasync function run() {}\nawait run();`)).toBe(false);
  expect(registersTests(`if (import.meta.main) await run();\n/regex/.test(x);`)).toBe(false);
  for (const line of [`test("a", () => {});`, `  test.each([1])("a", () => {});`, `for (const a of b) it(a, run);`, `describe.skipIf(x)("a", run);`]) expect(registersTests(line)).toBe(true);
});

test("every test file under packages and scripts registers a test", () => {
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args, "--", "packages", "scripts", "infra"], { cwd: ROOT }).stdout.toString().split("\n").filter((f) => /\.(test|spec)\.tsx?$/.test(f));
  expect(git("ls-files").length).toBeGreaterThan(1000);
  // git finds the few with no line that opens with a test, far faster than reading thousands of files here.
  const unsure = git("grep", "-LE", "^ *(test|it|describe)(\\.[a-zA-Z]+)*\\(");
  expect(unsure.filter((f) => !registersTests(readFileSync(join(ROOT, f), "utf8")))).toEqual([]);
}, 60_000);
