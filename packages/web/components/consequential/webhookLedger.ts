// Rotating a Kaneo or Jira source's webhook secret: what stops working at once and
// what the person does next (issue-sync.md S13, S14).
import type { SwitchLedger } from "./ConsequentialSwitch";

export function rotateWebhookLedger(r: { source: string; vendor?: string }): SwitchLedger {
  return {
    name: "Rotate webhook secret",
    subject: r.source,
    shift: null,
    figures: [{ value: "15 min", label: "sync until pasted", tone: "warn" }],
    rows: [
      { k: "Stops", v: "Deliveries on the old secret", tone: "warn" },
      { k: "Next", v: `Paste it in ${r.vendor ?? "Kaneo"}` },
      { k: "Meanwhile", v: "The sync still runs", tone: "ok" },
      { k: "Undo", v: "Not possible", tone: "warn" },
    ],
    confirm: "Rotate secret",
    keep: "Keep",
  };
}
