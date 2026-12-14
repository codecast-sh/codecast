"use client";

// Turning on sends recent transcripts for model review, so the switch uses the
// shared confirm flow. Off is one press and stops all future observer passes.
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useInboxStore } from "../../store/inboxStore";
import { ConsequentialSwitch, type SwitchLedger } from "../consequential/ConsequentialSwitch";
import { Switch } from "../ui/switch";

function askObserverLedger(): SwitchLedger {
  return {
    name: "Suggest missed asks",
    subject: "Your sessions",
    figures: [{ value: "1", label: "model call per settle, at most" }, { value: "3", label: "suggestions per session, at most" }],
    rows: [
      { k: "Reads", v: "Recent turns and decision cards", tone: "warn" },
      { k: "Runs", v: "After a settle with new agent text" },
      { k: "Usage", v: "Counts toward the workspace model limit, when set", tone: "warn" },
      { k: "Delivery", v: "Silent, below agent cards", tone: "ok" },
    ],
    stop: "Turn off here",
    confirm: "Turn on",
  };
}

export function AskObserverSwitch() {
  const { user } = useCurrentUser();
  const on = !!(user as any)?.ask_observer_enabled;
  const set = (value: boolean) => useInboxStore.getState().setAskObserverEnabled(value);
  return (
    <ConsequentialSwitch
      on={on}
      ledger={askObserverLedger()}
      onTurnOn={() => set(true)}
      onTurnOff={() => set(false)}
      trigger={({ on: isOn, press }) => <Switch checked={isOn} onCheckedChange={press} aria-label="Suggest missed asks" />}
    />
  );
}
