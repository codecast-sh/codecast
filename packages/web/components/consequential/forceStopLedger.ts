// The review shown before a force stop from inside one conversation (the header,
// the Session menu, the palette, the phone's actions sheet).
import type { SwitchLedger } from "./ConsequentialSwitch";

/** Force stop from inside one conversation: the kill (killSession), for when Stop does not end the turn. */
export function forceStopLedger(r: { title: string; working: boolean; subagents: number }): SwitchLedger {
  return {
    name: "Force stop",
    subject: r.title,
    shift: ["Running", "Killed"],
    figures: [
      { value: r.working ? "1" : "0", label: "turn cut off", tone: r.working ? "warn" : undefined },
      { value: String(r.subagents), label: r.subagents === 1 ? "subagent ends" : "subagents end", tone: r.subagents ? "warn" : undefined },
    ],
    rows: [
      { k: "Agent", v: "Process ended" },
      { k: "Lost", v: r.working ? "This turn's unfinished work" : "Nothing in flight", tone: r.working ? "warn" : undefined },
      { k: "Triggers", v: "Canceled" },
      { k: "Conversation", v: "Kept, under Killed" },
      { k: "To undo", v: "Restore · turn lost" },
    ],
    confirm: "Force stop",
    keep: "Keep running",
  };
}
