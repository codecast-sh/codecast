import { useMemo } from "react";
import { useSettingsData } from "./useSyncSettings";
import { useSyncDevices } from "./useSyncDevices";
import { useTrackedStore } from "../store/inboxStore";
import type { Device } from "../lib/deviceRow";
import { pinAccountsSig, pinChoices, pinRosterSig, runnableMachines, type AccountMachine, type PinChoices, type RunWhere } from "../lib/triggerPicks";
import type { TriggerPin } from "../app/triggers/triggerFormCheck";

/** The accounts and the Claude, Codex and OpenCode profiles of the viewer's own machines, read from the store (the accounts feed and the device roster,
 *  both the viewer's own and both fed by the sync host). The held pin is kept as a choice whatever the machines report.
 *  A machine is named as lacking a choice only when the trigger can run there (`where`, runnableMachines). */
export function useTriggerPinChoices(held: TriggerPin, where: RunWhere): PinChoices {
  useSyncDevices();
  const { data } = useSettingsData("accountProfiles");
  const s = useTrackedStore([(st) => pinRosterSig(st.machineRoster as Device[])]);
  const roster = s.machineRoster as Device[];
  const accounts = (data?.devices ?? []) as AccountMachine[];
  const runnable = runnableMachines(where, roster);
  const sig = `${runnable ? [...runnable].sort().join(",") : "?"}#${pinRosterSig(roster)}#${pinAccountsSig(accounts)}#${held.cc_account ?? ""}#${held.claude_profile ?? ""}#${held.codex_profile ?? ""}#${held.opencode_profile ?? ""}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => pinChoices({ accounts, machines: roster, held, runnable }), [sig]);
}
