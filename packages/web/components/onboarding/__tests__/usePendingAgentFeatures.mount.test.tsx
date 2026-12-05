// ct-105947 ("R is not a function", eg-6143): the pending agent features
// effect returned `clear()`, and clear() returns whatever updateClientUI
// returns (the stamped patch object, though it is typed void). React kept that
// object as the effect's cleanup and called it when `pending?.at` changed,
// which is exactly what clear() causes: the sync host's DashboardSync boundary
// caught "is not a function". A choice older than a week takes that path.
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// No machine online: the stale-choice path is the one that runs.
const realDeviceBadge = { ...(await import("../../DeviceBadge")) };
mock.module("../../DeviceBadge", () => ({ ...realDeviceBadge, useDevices: () => ({ devices: [] }) }));

const { useInboxStore } = await import("../../../store/inboxStore");
const { PendingAgentFeatures } = await import("../usePendingAgentFeatures");

test("a stale pending choice is cleared without handing React a non-function cleanup", () => {
  const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
  act(() => {
    useInboxStore.getState().updateClientUI({ agent_features_pending: { at: eightDaysAgo, slugs: [] } } as never);
  });
  expect(useInboxStore.getState().clientState.ui?.agent_features_pending).toBeTruthy();

  const errors: unknown[] = [];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host, {
    onUncaughtError: (e) => errors.push(e),
    onCaughtError: (e) => errors.push(e),
    onRecoverableError: (e) => errors.push(e),
  });
  act(() => root.render(<PendingAgentFeatures />));
  act(() => root.unmount());

  // The stale choice was cleared (the effect ran, and its own write re-ran it)...
  expect(useInboxStore.getState().clientState.ui?.agent_features_pending ?? null).toBeNull();
  // ...and neither the re-run nor the unmount called a non-function as the cleanup.
  expect(errors.map((e) => String(e))).toEqual([]);
});
