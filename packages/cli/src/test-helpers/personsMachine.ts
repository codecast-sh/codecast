/**
 * Make the test process look like a person's machine: one with a display.
 *
 * A Linux host running Codecast's own Xvfb screen (:99) with no DISPLAY owns
 * its browser (hostScreen.ts isScreenlessLinux), so on a runner with Xvfb :99
 * the browser suites that model a laptop (the human's Chrome as the default,
 * the setup card when it is not paired) would test the server path instead. Each test gets a DISPLAY, and
 * child processes spawned with `...process.env` inherit it; the undo runs after.
 */

import { afterEach, beforeEach } from "bun:test";

export function onPersonsMachineEachTest(): void {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.DISPLAY;
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) process.env.DISPLAY = ":0";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = saved;
  });
}
