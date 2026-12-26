import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { assertIsolatedTmux, killIsolatedTmuxServer } from "./isolatedTmuxServer.js";

// The server outlives the test run. Left in the checkout the tests ran in, it kept `cast ws destroy` from removing it.
test.if(process.platform === "linux")("the tests' tmux server does not hold the checkout they run in", () => {
  assertIsolatedTmux();
  killIsolatedTmuxServer(); // an earlier test file may have stopped it: this starts it again
  const pid = execFileSync("tmux", ["display-message", "-p", "#{pid}"], { encoding: "utf-8", env: { ...process.env } }).trim();
  expect(fs.readlinkSync(`/proc/${pid}/cwd`)).toBe("/");
});
