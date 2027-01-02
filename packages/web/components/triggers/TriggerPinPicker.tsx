"use client";

import { TRIGGER_PROFILE_FIELD, triggerPinLabel, triggerProfilesOf, type TriggerProfileKind } from "@codecast/shared/contracts/triggerAgent";
import { useT } from "../../hooks/useI18n";
import { useTriggerPinChoices } from "../../hooks/useTriggerPinChoices";
import { SelectBox } from "../ui/select-box";
import { pinProfileKind, type PinChoice } from "../../lib/triggerPicks";
import type { TriggerPin } from "../../app/triggers/triggerFormCheck";

const ACCOUNT = "account:";
/** What a profile's value starts with, by its kind. */
const PROFILE: Record<TriggerProfileKind, string> = { claude: "profile:", codex: "codex:", opencode: "opencode:" };

/** A pin the agent's picker lists none of (one of another client, that a row still
 *  carries): the form shows the one held as a choice of its own and keeps it until the person picks something else. */
const HELD_OTHER = "held:other";
const heldOther = (pin: TriggerPin, kind: TriggerProfileKind) =>
  (pin.cc_account && kind !== "claude") || triggerProfilesOf(pin).some((p) => p.kind !== kind) ? triggerPinLabel(pin) : undefined;

const valueOf = (pin: TriggerPin, kind: TriggerProfileKind) => {
  const profile = pin[TRIGGER_PROFILE_FIELD[kind]];
  if (kind === "claude" && pin.cc_account) return ACCOUNT + pin.cc_account;
  return profile ? PROFILE[kind] + profile : heldOther(pin, kind) ? HELD_OTHER : "";
};
const pinOfValue = (value: string, kind: TriggerProfileKind): TriggerPin =>
  value.startsWith(ACCOUNT) ? { cc_account: value.slice(ACCOUNT.length) }
    : value.startsWith(PROFILE[kind]) ? { [TRIGGER_PROFILE_FIELD[kind]]: value.slice(PROFILE[kind].length) } : {};

/** Who pays for a trigger's runs: the machine's own login, or for a Claude run one of the Claude accounts or provider
 *  profiles, for a Codex or an OpenCode run one of its own profiles. One control, so choosing one drops the other. A machine that lacks
 *  the choice refuses the run, which the line under it says. `held` is the pin the trigger already has, so it stays a
 *  choice when no machine reports it now. */
export function TriggerPinPicker({ agent, value, held, onChange }: { agent: string; value: TriggerPin; held: TriggerPin; onChange: (pin: TriggerPin) => void }) {
  const t = useT();
  const kind = pinProfileKind(agent) ?? "claude"; // an agent with no profiles of its own that holds a pin all the same shows what it holds in the Claude one, as it always has
  // Where the choice is missing, so a person sees it before a run is refused there.
  const optionText = (c: PinChoice) => {
    const note = !c.reported ? t("no machine has it now") : c.missingOn.length > 0 ? t("not on {machines}", { machines: c.missingOn.join(", ") }) : "";
    return note ? `${c.label} (${note})` : c.label;
  };
  const { accounts, profiles } = useTriggerPinChoices(held);
  const offered = profiles[kind];
  const profile = value[TRIGGER_PROFILE_FIELD[kind]];
  const profileGroup = kind === "codex" ? t("Codex profiles") : kind === "opencode" ? t("OpenCode profiles") : t("Provider profiles");
  const selected = kind === "claude" && value.cc_account ? accounts.find((c) => c.name === value.cc_account) : profile ? offered.find((c) => c.name === profile) : undefined;
  const other = heldOther(value, kind);
  const full = selected ? optionText(selected) : other ?? t("The machine's login");
  return (
    <>
      <SelectBox
        variant="bare"
        aria-label={t("Runs on")}
        title={full}
        value={valueOf(value, kind)}
        onChange={(e) => onChange(e.target.value === HELD_OTHER ? value : pinOfValue(e.target.value, kind))}
        wrapperClassName="min-w-0 max-w-full"
        className="min-w-0 truncate py-2"
      >
        <option value="">{t("The machine's login")}</option>
        {other && <option value={HELD_OTHER}>{other}</option>}
        {kind === "claude" && accounts.length > 0 && (
          <optgroup label={t("Claude accounts")}>
            {accounts.map((c) => <option key={c.name} value={ACCOUNT + c.name}>{optionText(c)}</option>)}
          </optgroup>
        )}
        {offered.length > 0 && (
          <optgroup label={profileGroup}>
            {offered.map((c) => <option key={c.name} value={PROFILE[kind] + c.name}>{optionText(c)}</option>)}
          </optgroup>
        )}
      </SelectBox>
      {selected && <span className="min-w-0 text-meta text-sol-text-dim">{t("A machine without it refuses the run")}</span>}
    </>
  );
}
