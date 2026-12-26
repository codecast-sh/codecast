import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const bare = (glob: string, push: RegExp) =>
  [...new Bun.Glob(glob).scanSync(import.meta.dir)]
    .filter((f) => f !== "gitPush.ts" && !/\.test\.ts$|testkit|__tests__/.test(f))
    .flatMap((f) => barePushes(readFileSync(join(import.meta.dir, f), "utf-8"), push).map((line) => `${f}:${line}`));

/** The lines a push matching `push` starts on, read over the whole text: its arguments may stand on the next line. */
const barePushes = (text: string, push: RegExp) => [...text.matchAll(push)].map((m) => text.slice(0, m.index).split("\n").length);

/** "push" as git's verb: an option, a remote, a template string that opens with either, or spread arguments follow it. */
const IN_SOURCE = /(?<!"--event",\s*)"push",\s*("(-|origin")|`(-|https|\$\{)|\.\.\.)/g;

describe("every git push codecast makes for itself starts with GIT_PUSH", () => {
  test("no source file starts one with a bare \"push\"", () => {
    expect(bare("**/*.ts", IN_SOURCE)).toEqual([]);
  });
  test("a bare push is seen in every shape the pushes have", () => {
    const shapes = ['"push", "-q", url', '"push", "origin", ref', '"push", `--force-with-lease=${ref}:${was}`, url', '"push", `https://${host}`', '"push", `${url}`', '"push", ...lease, url', '"push",\n  "--quiet"'];
    for (const s of shapes) expect({ s, seen: barePushes(`git(root, [${s}])`, IN_SOURCE) }).toEqual({ s, seen: [1] });
    expect(barePushes('gh(["--event", "push", "--created"]); fail("push", `push to ${upstream} failed`)', IN_SOURCE)).toEqual([]);
  });
  test("no shipped station pushes without --no-follow-tags", () => {
    expect(bare("workflow/templates/**/*.sh", /\bgit push (?!--no-follow-tags)-/g)).toEqual([]);
  });
});
