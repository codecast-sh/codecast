// ct-104123: after "Turn on all" is confirmed from the setup strip, the agents
// step reads done. The press only sends to machines online and reporting
// their setup, and keeps the rest as a pending choice; the step's done check
// must agree with what the press did, or the strip offers the same press again.
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// The roster feeder subscribes to Convex; the test owns the roster instead.
const realSync = { ...(await import("../../../hooks/useSyncDevices")) };
mock.module("../../../hooks/useSyncDevices", () => ({ ...realSync, useSyncDevices: () => ({ ready: true }) }));

const { useInboxStore } = await import("../../../store/inboxStore");
const { useSetupProgress } = await import("../../../hooks/useSetupProgress");
const { useAgentFeatureChoice } = await import("../../../hooks/useAgentFeatureChoice");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
const original = { setDeviceSnippet: useInboxStore.getState().setDeviceSnippet, updateClientUI: useInboxStore.getState().updateClientUI };
afterAll(() => {
  useInboxStore.setState(original as any);
  closeDomWindow(dom);
  restoreGlobals();
});

const machine = (id: string, online: boolean, reports: boolean) =>
  ({ device_id: id, label: id, platform: "darwin", last_seen: 1, is_remote: false, local_project_roots: [], online, settings: reports ? { snippets: {} } : undefined }) as any;

let pending: { slugs: string[] } | null = null;

function pressTurnOnAll(roster: any[]) {
  // Keep the pending choice locally (no server dispatch in a test).
  useInboxStore.setState((s: any) => ({
    machineRoster: roster,
    currentUser: { _id: "u1", name: "Pat", cli_version: "1.0.0" },
    clientStateInitialized: true,
    clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}), agent_features_pending: null } },
    // What the real action paints: the roster row gains the snippet.
    setDeviceSnippet: async (id: string, c: { snippet: string; enabled: boolean }) =>
      useInboxStore.setState((st: any) => ({ machineRoster: st.machineRoster.map((d: any) => d.device_id === id ? { ...d, settings: { ...d.settings, snippets: { ...d.settings?.snippets, [c.snippet]: c.enabled } } } : d) })),
    updateClientUI: (p: any) => useInboxStore.setState((st: any) => ({ clientState: { ...st.clientState, ui: { ...(st.clientState?.ui ?? {}), ...p } } })),
  }) as any);

  let choice: ReturnType<typeof useAgentFeatureChoice> | null = null;
  let agents: { done: boolean; state: string } | undefined;
  function Probe() {
    choice = useAgentFeatureChoice();
    agents = useSetupProgress().steps.find((x) => x.key === "agents");
    return null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<Probe />));
  expect(agents?.done).toBe(false);
  act(() => choice!.commit(true)); // SetupStepAction's AgentsAction onTurnOn
  const after = agents;
  pending = (useInboxStore.getState() as any).clientState.ui?.agent_features_pending ?? null;
  act(() => root.unmount());
  return after!;
}

test("only an offline machine reports its setup: the agents step is done after Turn on all", () => {
  const step = pressTurnOnAll([machine("laptop", false, true)]);
  expect(pending?.slugs.length).toBeGreaterThan(0); // the press kept the choice for the machine
  expect(step.done).toBe(true);
});

test("an online machine that reports no setup, beside an offline one that does: done after Turn on all", () => {
  const step = pressTurnOnAll([machine("desk", true, false), machine("laptop", false, true)]);
  expect(pending?.slugs.length).toBeGreaterThan(0);
  expect(step.done).toBe(true);
});

test("guard: an online machine that reports its setup is done after Turn on all", () => {
  const step = pressTurnOnAll([machine("laptop", true, true)]);
  expect(step.done).toBe(true);
});
