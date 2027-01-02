import { describe, test, expect, afterEach } from "bun:test";
import { createServer, type Server } from "node:net";
import {
  allocatePorts,
  computePorts,
  isPortFree,
  portsToEnv,
  PortAllocationError,
} from "./ports.js";
import type { WorkspaceManifest } from "./types.js";

// Every port here sits below 32768, outside Linux's ephemeral range
// (32768-60999). The parallel suite's own sockets take ports from that range,
// so a fixed port inside it is sometimes already in use and the probe tests fail.

// Track sockets we open during tests so afterEach can close them all.
const openServers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    openServers.map(
      (s) =>
        new Promise<void>((resolve) => {
          try {
            s.close(() => resolve());
          } catch {
            resolve();
          }
        }),
    ),
  );
  openServers.length = 0;
});

function holdPort(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    openServers.push(s);
    s.once("error", reject);
    s.once("listening", () => resolve(s));
    s.listen(port, "127.0.0.1");
  });
}

const sampleManifest = (): WorkspaceManifest => ({
  setup: { copy: [], share: [], install: [], generate: [], migrate: [] },
  ports: {
    web: { base: 23000, range: 100 },
    api: { base: 23001, range: 100 },
    db: { base: 23002, range: 100 },
  },
  services: {},
  env: {},
  teardown: { run: [] },
  browser: { enabled: false, headless: true, cdpPort: { base: 9222, range: 100 } },
  backend: "local",
});

// ---------------------------------------------------------------------------
// computePorts (pure arithmetic)
// ---------------------------------------------------------------------------

describe("computePorts", () => {
  test("returns base when index=0", () => {
    expect(computePorts(sampleManifest(), 0)).toEqual({
      web: 23000,
      api: 23001,
      db: 23002,
    });
  });

  test("base + index*range when index>0", () => {
    expect(computePorts(sampleManifest(), 2)).toEqual({
      web: 23200,
      api: 23201,
      db: 23202,
    });
  });

  test("empty ports → empty map", () => {
    const m = sampleManifest();
    m.ports = {};
    expect(computePorts(m, 5)).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// portsToEnv
// ---------------------------------------------------------------------------

describe("portsToEnv", () => {
  test("uppercases names and stringifies port numbers", () => {
    expect(portsToEnv({ web: 3000, api: 3001, db: 3002 })).toEqual({
      PORT_WEB: "3000",
      PORT_API: "3001",
      PORT_DB: "3002",
    });
  });

  test("empty ports → empty env", () => {
    expect(portsToEnv({})).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// allocatePorts (noProbe — purely arithmetic, fast)
// ---------------------------------------------------------------------------

describe("allocatePorts (noProbe)", () => {
  test("returns startIndex when noProbe=true", async () => {
    const m = sampleManifest();
    const alloc = await allocatePorts(m, { startIndex: 3, noProbe: true });
    expect(alloc.resourceIndex).toBe(3);
    expect(alloc.ports.web).toBe(23300);
    expect(alloc.env.PORT_WEB).toBe("23300");
  });

  test("five simultaneous workspaces get unique ports per name (sequential indices)", async () => {
    const m = sampleManifest();
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => allocatePorts(m, { startIndex: i, noProbe: true })),
    );
    const webPorts = results.map((r) => r.ports.web);
    const apiPorts = results.map((r) => r.ports.api);
    expect(new Set(webPorts).size).toBe(5);
    expect(new Set(apiPorts).size).toBe(5);
  });

  test("empty ports → empty allocation, startIndex preserved", async () => {
    const m = sampleManifest();
    m.ports = {};
    const alloc = await allocatePorts(m, { startIndex: 7 });
    expect(alloc).toEqual({ ports: {}, env: {}, resourceIndex: 7 });
  });
});

// ---------------------------------------------------------------------------
// allocatePorts (with TCP probe) — collision avoidance
// ---------------------------------------------------------------------------

describe("allocatePorts (live probe)", () => {
  test("happy path: ports free, returns first attempted index", async () => {
    const m = sampleManifest();
    const alloc = await allocatePorts(m, { startIndex: 0 });
    expect(alloc.resourceIndex).toBe(0);
    expect(alloc.ports.web).toBe(23000);
  });

  test("collision detected: bumps to next index", async () => {
    const m = sampleManifest();
    // Hold the 'web' port at index=0 so allocator must move to index=1.
    await holdPort(23000);
    const alloc = await allocatePorts(m, { startIndex: 0 });
    expect(alloc.resourceIndex).toBeGreaterThanOrEqual(1);
    // The chosen 'web' port should not be the held one.
    expect(alloc.ports.web).not.toBe(23000);
  });

  test("throws PortAllocationError when all attempts collide", async () => {
    const m: WorkspaceManifest = {
      ...sampleManifest(),
      ports: { web: { base: 24000, range: 1 } },
    };
    // Block 3 consecutive ports so all 3 attempted indices fail.
    await holdPort(24000);
    await holdPort(24001);
    await holdPort(24002);
    await expect(
      allocatePorts(m, { startIndex: 0, maxIndices: 3, maxExtensions: 0 }),
    ).rejects.toBeInstanceOf(PortAllocationError);
  });

  test("error carries the list of conflicting ports", async () => {
    const m: WorkspaceManifest = {
      ...sampleManifest(),
      ports: { web: { base: 24100, range: 1 } },
    };
    await holdPort(24100);
    try {
      await allocatePorts(m, { startIndex: 0, maxIndices: 1, maxExtensions: 0 });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(PortAllocationError);
      const pe = e as PortAllocationError;
      expect(pe.conflicts).toEqual([{ name: "web", port: 24100 }]);
    }
  });
});

describe("allocatePorts (reservations)", () => {
  test("skips reserved numbers regardless of their service name", async () => {
    const allocation = await allocatePorts(sampleManifest(), {
      reservedPorts: new Set([23001, 23102]),
    });
    expect(allocation.resourceIndex).toBe(2);
    expect(allocation.ports).toEqual({ web: 23200, api: 23201, db: 23202 });
  });

  test("reservations still apply when TCP probing is disabled", async () => {
    const allocation = await allocatePorts(sampleManifest(), {
      noProbe: true,
      reservedPorts: new Set([23000]),
    });
    expect(allocation.resourceIndex).toBe(1);
    expect(allocation.env.PORT_WEB).toBe("23100");
  });

  test("reports reserved conflicts when every candidate is claimed", async () => {
    await expect(allocatePorts(sampleManifest(), {
      maxIndices: 2, maxExtensions: 0,
      reservedPorts: new Set([23000, 23101]),
    })).rejects.toMatchObject({
      name: "PortAllocationError",
      conflicts: [{ name: "api", port: 23101 }],
    });
  });
});

// ---------------------------------------------------------------------------
// isPortFree
// ---------------------------------------------------------------------------

describe("isPortFree", () => {
  test("returns true for an unbound high port", async () => {
    // Pick a random high port that's almost certainly free.
    expect(await isPortFree(24900)).toBe(true);
  });

  test("returns false for a port we currently bind", async () => {
    await holdPort(24901);
    expect(await isPortFree(24901)).toBe(false);
  });
});

describe("allocatePorts (pool extension)", () => {
  const pooled = (): WorkspaceManifest => ({
    ...sampleManifest(),
    ports: { web: { base: 25000, range: 10 } },
  });

  function block(from: number, count: number): Set<number> {
    return new Set(Array.from({ length: count }, (_unused, i) => 25000 + (from + i) * 10));
  }

  test("extends upward by the pool's own size once every pooled index is taken", async () => {
    const allocation = await allocatePorts(pooled(), {
      maxIndices: 4,
      noProbe: true,
      reservedPorts: block(0, 4),
    });
    expect(allocation.resourceIndex).toBe(4);
    expect(allocation.extendedRange).toEqual({ poolSize: 4, from: 4, to: 7 });
  });

  test("keeps extending, one pool-sized block at a time", async () => {
    const allocation = await allocatePorts(pooled(), {
      maxIndices: 4,
      noProbe: true,
      reservedPorts: block(0, 9),
    });
    expect(allocation.resourceIndex).toBe(9);
    expect(allocation.extendedRange).toEqual({ poolSize: 4, from: 8, to: 11 });
  });

  test("an allocation inside the pool reports no extension", async () => {
    const allocation = await allocatePorts(pooled(), { maxIndices: 4, noProbe: true });
    expect(allocation.resourceIndex).toBe(0);
    expect(allocation.extendedRange).toBeUndefined();
  });

  test("a machine that keeps 40 workspaces with ports still has room for the next one", async () => {
    const allocation = await allocatePorts(pooled(), { noProbe: true, reservedPorts: block(0, 40) });
    expect(allocation.resourceIndex).toBe(40);
  });

  test("the last extension ends at the last valid port", async () => {
    const manifest = { ...pooled(), ports: { web: { base: 65530, range: 1 } } };
    const allocation = await allocatePorts(manifest, {
      noProbe: true, maxIndices: 4, reservedPorts: new Set([65530, 65531, 65532, 65533, 65534]),
    });
    expect(allocation.ports.web).toBe(65535);
    expect(allocation.extendedRange).toEqual({ poolSize: 4, from: 4, to: 5 });
  });

  test("never hands out a port above 65535", async () => {
    const wide: WorkspaceManifest = { ...sampleManifest(), ports: { web: { base: 60000, range: 1000 } } };
    await expect(allocatePorts(wide, { noProbe: true, startIndex: 6 })).rejects.toThrow("above 65535");
    const reservedPorts = new Set([60000, 61000, 62000, 63000, 64000, 65000]);
    await expect(allocatePorts(wide, { noProbe: true, reservedPorts })).rejects.toThrow("indices 0-5 are all taken");
  });

  test("gives up after maxExtensions blocks and names the range it searched", async () => {
    await expect(
      allocatePorts(pooled(), {
        maxIndices: 4,
        maxExtensions: 2,
        noProbe: true,
        reservedPorts: block(0, 12),
      }),
    ).rejects.toThrow("indices 0-11 are all taken (pool of 4, extended 2 times)");
  });
});
