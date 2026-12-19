// What a machine with one server pays for the multi-server code: one stat of
// servers.json per question, and one 5 second stat while the daemon runs. It
// opens and parses nothing.

import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { serversHarness } from "../test-helpers/serversHarness.js";
import { routedSync } from "./boot.js";
import { addressServesFolder, folderIsServedHere, refusalForOtherServer } from "./resolve.js";
import { diskScope } from "./scope.js";

const h = serversHarness("servers-cost-");
const onServers = (calls: unknown[][]) => calls.filter((c) => String(c[0]).endsWith("servers.json"));

describe("a machine with no servers.json", () => {
  test("the questions the daemon and the CLI ask on every call never open the file", () => {
    const read = spyOn(fs, "readFileSync");
    const stat = spyOn(fs, "statSync");
    try {
      for (let i = 0; i < 100; i++) {
        expect(addressServesFolder("https://me.example", "/w/a", h.dir)).toBe(true);
        expect(folderIsServedHere("/w/a", h.dir)).toBe(true);
        expect(diskScope(h.dir).open).toBe(true);
        expect(refusalForOtherServer({ folder: "/w/a" }, "cloud hosts", h.dir)).toBeNull();
      }
      expect(onServers(read.mock.calls)).toHaveLength(0);
      expect(onServers(stat.mock.calls)).toHaveLength(400);
    } finally {
      read.mockRestore();
      stat.mockRestore();
    }
  });

  test("the only timer it starts is the 5 second stat of the file, and without a restart hook there is none", () => {
    const timers = spyOn(globalThis, "setInterval");
    try {
      h.boot(null);
      expect(routedSync()).toBeNull();
      expect(timers.mock.calls).toHaveLength(0);
      h.boot(null, {}, { restart: () => {} });
      expect(timers.mock.calls).toHaveLength(1);
      expect(timers.mock.calls[0][1]).toBe(5_000);
      const read = spyOn(fs, "readFileSync");
      try {
        (timers.mock.calls[0][0] as () => void)();
        expect(onServers(read.mock.calls)).toHaveLength(0);
      } finally {
        read.mockRestore();
      }
    } finally {
      timers.mockRestore();
    }
  });
});
