import { expect, test } from "bun:test";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";
import { isolateCodecastDir, realCodecastDir } from "./codecastDir.js";

test("a file that redirects nothing still resolves CLI state away from ~/.codecast", () => {
  expect(path.resolve(defaultConfigDir())).not.toBe(realCodecastDir());
});

test("the private tmux directory stays outside both ~/.codecast and the run's config directory", () => {
  const tmuxDir = process.env.TMUX_TMPDIR;
  expect(tmuxDir).toBeDefined();
  for (const configDir of [realCodecastDir(), defaultConfigDir()]) {
    expect(path.relative(configDir, tmuxDir!).split(path.sep)[0]).toBe("..");
  }
});

test("a file that asks for isolation gets a directory of its own, and the run's back after", () => {
  const shared = process.env.CODECAST_DIR;
  const { dir, restore } = isolateCodecastDir();
  expect(dir).not.toBe(shared!);
  expect(defaultConfigDir()).toBe(dir);
  restore();
  expect(process.env.CODECAST_DIR).toBe(shared);
});
