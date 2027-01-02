"use client";

import { TRIGGER_PROFILE_FIELD, triggerPinLabel, triggerProfilesOf, type TriggerProfileKind } from "@codecast/shared/contracts/triggerAgent";
import { useT } from "../../hooks/useI18n";
import { SelectBox } from "../ui/select-box";
import { pinProfileKind, type PinChoice, type PinChoices } from "../../lib/triggerPicks";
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
 *  profiles, for a Codex or an OpenCode run one of its own profiles. One control, so choosing one drops the other. A machine
 *  where the trigger can run and the choice is missing refuses the run: one is named beside the box, several are counted
 *  and named on its hover. `choices` hold the pin the trigger already has too, so it stays a choice when no machine reports it now. */
export function TriggerPinPicker({ agent, value, choices, onChange }: { agent: string; value: TriggerPin; choices: PinChoices; onChange: (pin: TriggerPin) => void }) {
  const t = useT();
  const kind = pinProfileKind(agent) ?? "claude"; // an agent with no profiles of its own that holds a pin all the same shows what it holds in the Claude one, as it always has
  const { accounts, profiles } = choices;
  // One machine that lacks the choice by its name, more than one by their number: an account can have twenty.
  const notOn = (machines: string[]) => machines.length === 1 ? t("not on {machines}", { machines: machines[0]! }) : t("not on {count} machines", { count: machines.length });
  // Where the choice is missing, so a person sees it before a run is refused there. The chosen one says it beside the box instead.
  const optionText = (c: PinChoice, chosen = false) => {
    const note = !c.reported ? t("no machine has it now") : c.missingOn.length > 0 && !chosen ? notOn(c.missingOn) : "";
    return note ? `${c.label} (${note})` : c.label;
  };
  const offered = profiles[kind];
  const profile = value[TRIGGER_PROFILE_FIELD[kind]];
  const profileGroup = kind === "codex" ? t("Codex profiles") : kind === "opencode" ? t("OpenCode profiles") : t("Provider profiles");
  const selected = kind === "claude" && value.cc_account ? accounts.find((c) => c.name === value.cc_account) : profile ? offered.find((c) => c.name === profile) : undefined;
  const other = heldOther(value, kind);
  const full = selected ? optionText(selected) : other ?? t("The machine's login");
  const chosenValue = valueOf(value, kind);
  const lacking = selected?.missingOn.length ? selected.missingOn : undefined;
  const text = (c: PinChoice, option: string) => optionText(c, option === chosenValue);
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
            {accounts.map((c) => <option key={c.name} value={ACCOUNT + c.name}>{text(c, ACCOUNT + c.name)}</option>)}
          </optgroup>
        )}
        {offered.length > 0 && (
          <optgroup label={profileGroup}>
            {offered.map((c) => <option key={c.name} value={PROFILE[kind] + c.name}>{text(c, PROFILE[kind] + c.name)}</option>)}
          </optgroup>
        )}
      </SelectBox>
      {lacking && <span className="min-w-0 text-meta text-sol-text-dim" title={`${lacking.length > 1 ? `${lacking.join(", ")}\n` : ""}${t("The run is refused there")}`}>{notOn(lacking)}</span>}
    </>
  );
}
