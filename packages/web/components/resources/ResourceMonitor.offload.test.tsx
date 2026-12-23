import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { ResourceMonitor } from "./ResourceMonitor";
import type { ResourceMachine } from "./types";

test("an online Mac with a twelve-minute-old empty process list still offers cloud offload", () => {
  const mac: ResourceMachine = {
    deviceId: "mac", name: "Main Mac", platform: "darwin", role: "local", online: true,
    history: [], receivedAt: 1,
    snapshot: { version: 1, deviceId: "mac", platform: "darwin", processes: [], groups: [],
      omittedProcessCount: 0, collectionDurationMs: 1, limitations: [],
      sample: { at: 1, memoryTotal: 1000, memoryAvailable: 100, memoryAvailableIsEstimate: true,
        pressure: "normal", load1: 726, logicalCpus: 16, processCount: 0 } },
  };
  for (const machines of [[], [mac], [{ ...mac, online: false }], [{ ...mac, snapshot: undefined }], [{ ...mac, role: "cloud_linux" as const }]]) {
    const html = renderToStaticMarkup(<MemoryRouter>
      <ResourceMonitor machines={machines} sessions={[]} now={720001} ready={!!machines.length} renderMigration={() => null} />
    </MemoryRouter>);
    expect(html).toContain("Offload to cloud");
    expect(html).toContain('type="range"');
    expect(html).toContain('max="100"');
  }
});
