// Preview entry: the chip of a pull request this person's own machine watches (no GitHub App), in every state it has,
// beside one the App serves. Made-up repositories and titles. `?theme=light` flips the theme (default dark).
import "../app/globals.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { PrStatusChip } from "../components/PrStatusChip";
import { ModernBranchChip } from "../components/inbox/ModernCardParts";
import type { InboxSession, PrStatus } from "../store/inboxStore";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.add(params.get("theme") === "light" ? "light" : "dark", "modern-style");

const now = Date.now();
const MIN = 60_000;
const status = (number: number, watch?: PrStatus["watch"], state = "open"): PrStatus => ({
  pr_id: `p${number}`, repository: "acme/widgets", number, title: "Make the kiosk sign-in text-only", state, at: now, ...(watch ? { watch } : {}),
});

const ROWS: Array<{ name: string; status: PrStatus }> = [
  { name: "served by the GitHub App (opens its codecast page)", status: status(12) },
  { name: "watched, last look 2 minutes ago", status: status(41, { looked_at: now - 2 * MIN }) },
  { name: "gh signed out", status: status(42, { looked_at: now - 1 * MIN, problem: "signed_out" }) },
  { name: "gh has no access", status: status(43, { looked_at: now - 1 * MIN, problem: "no_access" }) },
  { name: "gh cannot find it", status: status(44, { looked_at: now - 1 * MIN, problem: "not_found" }) },
  { name: "GitHub is rate limiting", status: status(45, { looked_at: now - 1 * MIN, problem: "rate_limited" }) },
  { name: "this machine is off (last look 40 minutes ago)", status: status(46, { looked_at: now - 40 * MIN }) },
  { name: "watched, merged", status: status(47, { looked_at: now - 2 * MIN }, "merged") },
];

const sessionOf = (pr: PrStatus) => ({ _id: "s1", session_id: "s1", pr_status: pr }) as unknown as InboxSession;

function App() {
  return (
    <MemoryRouter>
      <div className="min-h-screen bg-sol-bg text-sol-text" style={{ padding: "28px 36px 60px" }}>
        <table style={{ borderSpacing: "0 10px" }} data-watched-chip-rows>
          <thead><tr className="text-meta text-sol-text-dim"><th align="left">state</th><th align="left">card</th><th align="left">panel</th><th align="left">session card chip</th></tr></thead>
          <tbody>
            {ROWS.map((row) => (
              <tr key={row.name} data-row={row.status.number}>
                <td className="pr-6 text-[13px] text-sol-text-secondary">{row.name}</td>
                <td className="pr-6"><PrStatusChip status={row.status} /></td>
                <td className="pr-6"><PrStatusChip status={row.status} size="panel" reach={null} /></td>
                <td><ModernBranchChip session={sessionOf(row.status)} showBranch={false} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </MemoryRouter>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
