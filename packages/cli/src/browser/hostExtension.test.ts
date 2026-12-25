import { expect, test } from "bun:test";
import { readyHostChrome, type HostChromeDeps } from "./hostExtension";
import type { BridgeHostStatus, ProvenBridge } from "./bridge/host";

function fixture(connected = false, loadFails = false) {
  const calls: string[] = [];
  let loaded = false;
  let paired = false;
  const deps: HostChromeDeps = {
    bridge: { port: 1234 } as ProvenBridge,
    wait: async () => ({ extensionConnected: connected || paired } as BridgeHostStatus),
    start: async () => { calls.push("start"); return { port: 5678, hostExtension: true }; },
    wasPaired: () => true,
    markPaired: () => { calls.push("mark"); },
    load: async port => {
      expect(port).toBe(5678);
      calls.push("load");
      if (loadFails) throw new Error("load failed");
      loaded = true;
      return "extension";
    },
    pair: async (port, bridgePort) => {
      expect([port, bridgePort]).toEqual([5678, 1234]);
      if (!loaded) throw new Error("worker missing");
      calls.push("pair");
      paired = true;
    },
  };
  return { deps, calls };
}

test("a saved successful load with a missing worker reloads before pairing", async () => {
  const f = fixture();
  expect(await readyHostChrome(() => {}, f.deps)).toMatchObject({ ok: true, paired: true });
  expect(f.calls).toEqual(["start", "load", "mark", "pair"]);
});

test("a connected extension is left alone", async () => {
  const f = fixture(true);
  expect(await readyHostChrome(() => {}, f.deps)).toMatchObject({ ok: true, paired: false });
  expect(f.calls).toEqual([]);
});

test("failed loading does not mark or pair the extension", async () => {
  const f = fixture(false, true);
  await expect(readyHostChrome(() => {}, f.deps)).rejects.toThrow("load failed");
  expect(f.calls).toEqual(["start", "load"]);
});
