import { describe, expect, test } from "bun:test";
import type { CloudHost } from "../browser/cloudHost.js";
import { hostResolver } from "./hosts.js";

const registered = { id: "i-1", provider: "aws", user: "ubuntu", keyPath: "/k", address: "10.0.0.1", deviceId: "box" } as unknown as CloudHost;

function world(opts: { answers?: string; online?: boolean; failFirst?: boolean }) {
  const ups: unknown[] = [];
  let asked = 0;
  const resolve = hostResolver(() => {}, async () => opts.online ?? true, {
    hostForDevice: () => registered,
    readHostDeviceId: () => { asked++; return opts.answers; },
    ensureUp: async (h, _p, _ph, o) => {
      ups.push(o?.runningAt);
      if (opts.failFirst && ups.length === 1) throw new Error("no route");
      return h;
    },
  });
  return { resolve, ups, asked: () => asked };
}

describe("hostResolver", () => {
  test("an online host that answers at its known address is reached without asking the provider to start it", async () => {
    const w = world({ answers: "box" });
    expect((await w.resolve("box")).host.address).toBe("10.0.0.1");
    expect(w.ups).toEqual(["10.0.0.1"]);
  });

  test("another machine at the old address, or no answer, goes through the provider", async () => {
    for (const answers of ["someone-else", undefined]) {
      const w = world({ answers });
      await w.resolve("box");
      expect(w.ups).toEqual([undefined]);
    }
  });

  test("a sleeping host is not probed", async () => {
    const w = world({ answers: "box", online: false });
    await w.resolve("box");
    expect(w.asked()).toBe(0);
    expect(w.ups).toEqual([undefined]);
  });

  test("a step that needs a host already being woken joins that wake; a failed wake is tried again", async () => {
    const w = world({ answers: "box" });
    await Promise.all([w.resolve("box"), w.resolve("box")]);
    expect(w.ups).toHaveLength(1);
    const f = world({ online: false, failFirst: true });
    await expect(f.resolve("box")).rejects.toThrow("no route");
    await f.resolve("box");
    expect(f.ups).toHaveLength(2);
  });
});
