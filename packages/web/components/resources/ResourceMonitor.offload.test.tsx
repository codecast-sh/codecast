import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { buildScenario } from "./fixtures";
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

/** Runs `body` with a jsdom window installed and a root to draw into. */
async function inDom(body: (root: ReturnType<typeof createRoot>, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://codecast.test/resources", pretendToBeVisual: true });
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await body(root, container);
  } finally {
    act(() => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test("the pressure link waits for a plan and retains its review when samples lapse", async () => {
  const now = 1_800_000_000_000;
  const data = buildScenario("pressure", now);
  const source = data.plans.find(p => p.incident)!;
  await inDom(async (root, container) => {
  const draw = (plans: typeof data.plans, plansPending = false, machines = data.machines) => act(() => {
    root.render(<MemoryRouter><ResourceMonitor {...data} now={now} machines={machines} actions={{ onStartOffload: () => "test" }} plans={plans} plansPending={plansPending}
      openOffload={source.deviceId} renderMigration={() => <div>Manual picker</div>} /></MemoryRouter>);
  });
    await draw([], true, data.machines.map(m => ({ ...m, snapshot: undefined })));
    expect(container.querySelector(".res-review")).toBeNull();
    await draw([], true, data.machines.map(m => ({ ...m, receivedAt: now - 720000 })));
    expect(container.querySelector(".res-review")).toBeNull();
    expect(container.querySelector("[data-offload-bar]")?.textContent).toContain("eligible sessions");
    await draw([], true);
    expect(container.querySelector(".res-review")).toBeNull();
    const excluded = { ...source, candidates: [], notOffered: [{ sessionId: source.candidates[0].sessionId, reason: "Pinned" }] };
    await draw([excluded]);
    expect(container.querySelector(".res-review")).toBeTruthy();
    expect(container.querySelector(".res-review")?.textContent).not.toContain("Manual picker");
    await act(() => root.render(null));
    await draw(data.plans);
    const panel = container.querySelector(".res-review");
    expect(panel?.querySelector('input[type="range"]')).toBeTruthy();
    await draw([]);
    expect(container.querySelector(".res-review")).toBe(panel);
    expect(panel?.textContent).not.toContain("Manual picker");
    expect(panel?.querySelector('button[title="Waiting for a fresh machine sample"]:disabled')).toBeTruthy();
  });
}, 30_000);

test("where background priority is refused, a new request cannot be pressed and an old one can be cleared", async () => {
  const now = 1_800_000_000_000;
  const data = buildScenario("pressure", now);
  const source = data.plans.find(p => p.incident)!;
  const row = { reason: "Works on local files", cpu: 300, rss: 100, lowered: 0, processCount: 1, backgroundBlocked: "Background priority needs a Mac" };
  const plan = { ...source, staying: [{ ...row, sessionId: "new", background: false }, { ...row, sessionId: "asked", background: true }] };
  const pressed: unknown[][] = [];
  await inDom(async (root, container) => {
    await act(async () => root.render(<MemoryRouter><ResourceMonitor {...data} now={now} plans={[plan]} openOffload={source.deviceId}
      actions={{ onStartOffload: () => "test", onSetBackground: (...args) => { pressed.push(args); } }} renderMigration={() => null} /></MemoryRouter>));
    const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-staying="${id}"] button`)!;
    expect(button("new").disabled).toBe(true);
    expect(button("new").title).toBe("Background priority needs a Mac");
    expect(button("asked").disabled).toBe(false);
    expect(button("asked").title).toContain("press to clear");
    await act(async () => { button("new").click(); button("asked").click(); });
    expect(pressed).toEqual([[source.deviceId, "asked", false]]);
  });
}, 30_000);
