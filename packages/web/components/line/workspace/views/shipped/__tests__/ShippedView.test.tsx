import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { JSDOM } from "jsdom";

// The header's counts open the list at their state; the map row is the one the strip reads.
const shipped = [
  { taskId: "t1", ref: "ct-1", title: "One", state: "regressed", shippedAt: 1, until: 2, reopenedBy: null },
  { taskId: "t2", ref: "ct-2", title: "Two", state: "watching", shippedAt: 1, until: 9e12, reopenedBy: null },
  { taskId: "t3", ref: "ct-3", title: "Three", state: "watching", shippedAt: 1, until: 9e12, reopenedBy: null },
  { taskId: "t4", ref: "ct-4", title: "Four", state: "verified", shippedAt: 1, until: 2, reopenedBy: null },
];
const realMap = { ...(await import("../../../../../../hooks/useFlowMap")) };
mock.module("../../../../../../hooks/useFlowMap", () => ({ ...realMap, useFlowMapRow: () => ({ shipped, sources: [] }) }));
const { ShippedView } = await import("../ShippedView");
import { lineSelectionSearch, readLineSelection, type LineSelectionPatch } from "../../../../../../lib/line/lineWorkspaceUrl";

const draw = (search: string) => {
  const selection = readLineSelection(new URLSearchParams(search));
  const href = (p: LineSelectionPatch) => `/flows${lineSelectionSearch(new URLSearchParams(search), p)}`;
  return new JSDOM(renderToStaticMarkup(<MemoryRouter><ShippedView {...({ space: "team:x", workspace: { now: 1000 }, href, select: () => {}, selection } as any)} /></MemoryRouter>)).window.document;
};
const rows = (doc: Document) => [...doc.querySelectorAll("[data-shipped-row]")].map((r) => r.getAttribute("data-shipped-row"));

describe("Shipped's counts open the list at their state", () => {
  test("each count is a link to its state, and its number is the rows that state lists", () => {
    const all = draw("view=shipped");
    for (const a of all.querySelectorAll("[data-shipped-show]")) {
      const state = a.getAttribute("data-shipped-show")!;
      expect(new URL(a.getAttribute("href")!, "https://x").searchParams.get("show")).toBe(state);
      expect(rows(draw(`view=shipped&show=${state}`)).length).toBe(Number(a.querySelector("b")?.textContent));
    }
    expect(rows(draw("view=shipped&show=watching"))).toEqual(["ct-2", "ct-3"]);
    expect(rows(all).length).toBe(4);
  });
});
