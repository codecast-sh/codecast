// Preview entry: the real TrackerFields component for one synced task, in the task page's property card, over made-up
// rows seeded into the store. `?provider=github|linear|kaneo`, `?theme=light` (default dark).
import "../app/globals.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { useInboxStore } from "./mocks/trackerStore";
import { TrackerFields } from "../components/tasks/TrackerFields";

const params = new URLSearchParams(window.location.search);
const provider = (params.get("provider") ?? "github") as "github" | "linear" | "kaneo";
document.documentElement.classList.add(params.get("theme") === "light" ? "light" : "dark", "modern-style");

const ROWS = {
  github: {
    external: { provider: "github", identifier: "acme/shop#412", state_name: "Open" },
    fields: [
      { key: "milestone", type: "link", text: "Holiday release", url: "https://github.com/acme/shop/milestone/7" },
      { key: "issue_type", type: "choice", text: "Bug" },
    ],
  },
  linear: {
    external: { provider: "linear", identifier: "SHP-88", state_name: "In Review" },
    fields: [
      { key: "cycle", type: "choice", text: "Cycle 14" },
      { key: "estimate", type: "number", number: 3 },
      { key: "project", type: "link", text: "Checkout rewrite", url: "https://linear.app/acme/project/checkout-rewrite" },
      { key: "project_milestone", type: "choice", text: "Beta" },
      { key: "due_date", type: "date", date: "2026-12-31" },
    ],
  },
  kaneo: {
    external: { provider: "kaneo", identifier: "KAN-17", state_name: "In Progress" },
    fields: [
      { key: "start_date", type: "date", date: "2026-12-14T00:00:00.000Z" },
      { key: "due_date", type: "date", date: "2026-12-24T00:00:00.000Z" },
    ],
  },
} as const;

const row = ROWS[provider];
useInboxStore.setState({ trackerFields: { task1: { _id: "task1", fields: row.fields, _cachedAt: Date.now() } } } as any);

function App() {
  return (
    <div className="min-h-screen bg-sol-bg text-sol-text" style={{ padding: "28px 36px" }}>
      <div className="max-w-md rounded-lg border border-sol-border/40 divide-y divide-sol-border/20 py-1">
        <div className="grid grid-cols-[7rem_1fr] items-start px-4 py-1.5">
          <span className="text-xs text-sol-text-dim pt-0.5">Issue</span>
          <span className="flex flex-wrap items-center gap-x-2 text-xs text-sol-text-muted">
            <span className="text-sol-cyan">{row.external.identifier}</span>
            <span>{row.external.state_name}</span>
          </span>
        </div>
        <TrackerFields task={{ _id: "task1", external: { provider } }} />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
