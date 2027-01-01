// The second run of a CI job's failed test files (tests-once-more.ts), against real bun runs of small files.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flakyIn, parseFailures, secondRunNotes } from "../../packages/shared/contracts/ciFailures";
import { reported, stillUnproven, unproven } from "./tests-once-more";

const PASS = `import { test } from "bun:test"; test("fine", () => {});`;
const FAIL = `import { expect, test } from "bun:test"; test("broken", () => { expect(1).toBe(2); });`;
/** Goes wrong as `how` says on its first run, and is fine on the next. */
const once = (name: string, how: string) => `import { expect, test } from "bun:test"; import { existsSync, writeFileSync } from "node:fs";
const first = !existsSync("./${name}.ran"); writeFileSync("./${name}.ran", "1");
${how === "load" ? `if (first) throw new Error("no load");` : ""}
test("now and then", () => { ${how === "crash" ? "if (first) process.exit(3);" : how === "fail" ? "expect(first).toBe(false);" : ""} });`;

/** The wrapper over `files`, run as a CI step runs it: its exit code, its output, and which files ran how often. */
function wrapped(files: Record<string, string>, flags: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "once-more-test-"));
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "package.json"), "{}");
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, "src", `${name}.test.ts`), body);
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "tests-once-more.ts"), process.execPath, "test", "--parallel=2", ...flags, `--reporter=junit`, `--reporter-outfile=${join(dir, "junit.xml")}`, ...Object.keys(files).map((n) => `./src/${n}.test.ts`)], { cwd: dir, env: { ...process.env, CI: "true", GITHUB_ACTIONS: "true" }, stderr: "pipe", stdout: "pipe" });
    const out = r.stdout.toString() + r.stderr.toString();
    return { code: r.exitCode, out, again: /running them once more: (.*)/.exec(out)?.[1]?.split(" ").sort() ?? [], junit: reported(readFileSync(join(dir, "junit.xml"), "utf8")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a test step whose files fail", () => {
  test("all passing: nothing runs again", () => {
    expect(wrapped({ a: PASS, b: PASS })).toMatchObject({ code: 0, again: [] });
  });

  for (const how of ["fail", "load", "crash"]) test(`one that goes wrong once (${how}) runs again alone, the step passes, and the log names it`, () => {
    const r = wrapped({ a: PASS, now: once("now", how) });
    expect(r.code).toBe(0);
    expect(r.again).toContain("./src/now.test.ts");
    expect(flakyIn(r.out)).toContain("src/now.test.ts");
  });

  test("one that fails both times keeps the step red, beside one that passed again, and only it is read as failing", () => {
    const r = wrapped({ a: PASS, now: once("now", "fail"), bad: FAIL });
    expect(r.code).not.toBe(0);
    expect(r.again).toEqual(["./src/bad.test.ts", "./src/now.test.ts"]);
    expect(flakyIn(r.out)).toBeNull();
    // Only the test that failed both times is named as such: Land takes it as the run's answer.
    expect(secondRunNotes(r.out)).toHaveLength(1);
    expect(secondRunNotes(r.out)[0]).toMatch(/^failed again when run once more: \S*src\/bad\.test\.ts > broken$/);
    // The report recorded times are read from is the whole first run's.
    expect([...r.junit.keys()].sort()).toEqual(["src/a.test.ts", "src/bad.test.ts", "src/now.test.ts"]);
  });

  // Found in review of ct-123205: bun exits 0 on a file that ran no test, so a zero exit alone cleared these.
  const vanish = (rest: string) => `import { beforeAll, describe, expect, test } from "bun:test"; import { existsSync, writeFileSync } from "node:fs";
const first = !existsSync("./gone.ran"); writeFileSync("./gone.ran", "1"); ${rest}`;
  const GONE = {
    "registers no test": vanish(`if (first) test("seen", () => { expect(1).toBe(2); });`),
    "skips it": vanish(`test.skipIf(!first)("seen", () => { expect(1).toBe(2); }); test("other", () => {});`),
    "runs only its others": vanish(`if (first) test("seen", () => { expect(1).toBe(2); }); test("other", () => {});`),
    "loads, with nothing in it": vanish(`if (first) throw new Error("no load");`),
    "skips what a failed hook held": vanish(`describe("g", () => { beforeAll(() => { if (first) throw new Error("hook"); }); test.skipIf(!first)("held", () => {}); }); test("other", () => {});`),
  };
  for (const [how, gone] of Object.entries(GONE)) for (const beside of [false, true]) test(`a failed file whose second run ${how} stays red${beside ? ", beside one that passes again" : ""}`, () => {
    const r = wrapped({ a: PASS, gone, ...(beside ? { now: once("now", "fail") } : {}) });
    expect(r.code).not.toBe(0);
    expect(r.again).toContain("./src/gone.test.ts");
    expect(secondRunNotes(r.out)).toEqual([]);
    expect(r.out).toContain("not seen passing in the second run: ./src/gone.test.ts");
    expect(flakyIn(r.out)).toBeNull();
  });

  test("a hook that fails once clears when its tests then run", () => {
    const r = wrapped({ a: PASS, gone: vanish(`describe("g", () => { beforeAll(() => { if (first) throw new Error("hook"); }); test("held", () => {}); });`) });
    expect(r.code).toBe(0);
    expect(flakyIn(r.out)).toContain("src/gone.test.ts");
  });

  test("more than five files that did not pass are the change: nothing runs again", () => {
    expect(wrapped(Object.fromEntries("abcdef".split("").map((n) => [n, FAIL])))).toMatchObject({ code: 1, again: [] });
  });

  test("a file --bail stopped before never counts as passed", () => {
    const r = wrapped({ a: FAIL, b: FAIL, c: FAIL }, ["--bail=1"]);
    expect(r.code).not.toBe(0);
    expect(r.again.length).toBe(3);
  });
});

test("a file is proven only by a report of it with no failure", () => {
  const xml = `<testsuites><testsuite name="src/ok.test.ts" file="src/ok.test.ts" failures="0"><testcase name="x" file="src/ok.test.ts" /></testsuite>
    <testsuite name="src/bad.test.ts" file="src/bad.test.ts" failures="1"><testsuite name="group" file="src/bad.test.ts" failures="1"><testcase name="says &quot;no&quot;" file="src/bad.test.ts"><failure type="AssertionError" /></testcase></testsuite></testsuite>
    <testsuite name="src/died.test.ts" failures="1"><testcase name="(worker crashed)" ><failure message="worker process crashed"></failure></testcase></testsuite></testsuites>`;
  const files = ["ok", "bad", "died", "missing"].map((n) => `./src/${n}.test.ts`);
  expect(unproven(files, reported(xml))).toEqual(files.slice(1));
  expect(reported(xml).get("src/bad.test.ts")).toEqual([{ scope: "", name: 'says "no"', how: "fail" }]);
});

test("the log's line is read through a runner's timestamps, and a job's failures leave out what passed again", () => {
  const t = "2027-01-01T05:00:00.000Z ";
  const log = [`${t}##[group]Run bun x`, `${t}bun test v1.3.14`, `${t}##[group]src/now.test.ts:`, `${t}(fail) now and then [1.00ms]`, `${t}##[endgroup]`, `${t} 1 fail`,
    `${t}bun test v1.3.14`, `${t}##[group]src/now.test.ts:`, `${t}(pass) now and then [1.00ms]`, `${t}##[endgroup]`, `${t}flaky, passed when run again: src/now.test.ts > now and then`, `${t}##[error]Process completed with exit code 1.`].join("\n");
  expect(flakyIn(log)).toBe("src/now.test.ts > now and then");
  expect(parseFailures("test-web", log).some((f) => f.test === "now and then")).toBe(false);
});

test("a name shared by several tests is proven only when as many pass as the first run listed", () => {
  const c = (how: "pass" | "fail" | "skip", scope = "g") => ({ scope, name: "each", how });
  expect(stillUnproven([c("pass"), c("fail")], [c("pass")])).toEqual(["each"]);
  expect(stillUnproven([c("pass"), c("fail")], [c("pass"), c("pass", "h")])).toEqual(["each"]);
  expect(stillUnproven([c("pass"), c("fail")], [c("pass"), c("pass")])).toEqual([]);
});
