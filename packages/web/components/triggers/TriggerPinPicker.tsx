"use client";

import { triggerPinLabel, triggerProfilesOf } from "@codecast/shared/contracts/triggerAgent";
import { useT } from "../../hooks/useI18n";
import { useTriggerPinChoices } from "../../hooks/useTriggerPinChoices";
import { SelectBox } from "../ui/select-box";
import { pinProfileKind, type PinChoice } from "../../lib/triggerPicks";
import type { TriggerPin } from "../../app/triggers/triggerFormCheck";

const ACCOUNT = "account:";
const PROFILE = "profile:";
const OPENCODE = "opencode:";

/** A pin the agent's picker lists none of (a Codex profile, or one of the other client that a row stored with both
 *  carries): the form shows the one held as a choice of its own and keeps it until the person picks something else. */
const HELD_OTHER = "held:other";
const heldOther = (pin: TriggerPin, kind: "claude" | "opencode") =>
  (pin.cc_account && kind !== "claude") || triggerProfilesOf(pin).some((p) => p.kind !== kind) ? triggerPinLabel(pin) : undefined;

const valueOf = (pin: TriggerPin, kind: "claude" | "opencode") =>
  kind === "claude" && pin.cc_account ? ACCOUNT + pin.cc_account
    : kind === "claude" && pin.claude_profile ? PROFILE + pin.claude_profile
      : kind === "opencode" && pin.opencode_profile ? OPENCODE + pin.opencode_profile
        : heldOther(pin, kind) ? HELD_OTHER : "";
const pinOfValue = (value: string): TriggerPin =>
  value.startsWith(ACCOUNT) ? { cc_account: value.slice(ACCOUNT.length) }
    : value.startsWith(PROFILE) ? { claude_profile: value.slice(PROFILE.length) }
      : value.startsWith(OPENCODE) ? { opencode_profile: value.slice(OPENCODE.length) } : {};

/** Who pays for a trigger's runs: the machine's own login, or for a Claude run one of the Claude accounts or provider
 *  profiles, for an OpenCode run one of its profiles. One control, so choosing one drops the other. A machine that lacks
 *  the choice refuses the run, which the line under it says. `held` is the pin the trigger already has, so it stays a
 *  choice when no machine reports it now. */
export function TriggerPinPicker({ agent, value, held, onChange }: { agent: string; value: TriggerPin; held: TriggerPin; onChange: (pin: TriggerPin) => void }) {
  const t = useT();
  const kind = pinProfileKind(agent) ?? "claude"; // an agent with no picker of its own (a Codex trigger that holds a pin) shows what it holds in the Claude one, as it always has
  // Where the choice is missing, so a person sees it before a run is refused there.
  const optionText = (c: PinChoice) => {
    const note = !c.reported ? t("no machine has it now") : c.missingOn.length > 0 ? t("not on {machines}", { machines: c.missingOn.join(", ") }) : "";
    return note ? `${c.label} (${note})` : c.label;
  };
  const { accounts, profiles, opencodeProfiles } = useTriggerPinChoices(held);
  const selected = kind === "opencode"
    ? value.opencode_profile ? opencodeProfiles.find((c) => c.name === value.opencode_profile) : undefined
    : value.cc_account ? accounts.find((c) => c.name === value.cc_account) : value.claude_profile ? profiles.find((c) => c.name === value.claude_profile) : undefined;
  const full = selected ? optionText(selected) : t("The machine's login");
  return (
    <>
      <SelectBox
        variant="bare"
        aria-label={t("Runs on")}
        title={full}
        value={valueOf(value, kind)}
        onChange={(e) => onChange(e.target.value === HELD_OTHER ? value : pinOfValue(e.target.value))}
        wrapperClassName="min-w-0 max-w-full"
        className="min-w-0 truncate py-2"
      >
        <option value="">{t("The machine's login")}</option>
        {heldOther(value, kind) && <option value={HELD_OTHER}>{heldOther(value, kind)}</option>}
        {kind !== "opencode" && accounts.length > 0 && (
          <optgroup label={t("Claude accounts")}>
            {accounts.map((c) => <option key={c.name} value={ACCOUNT + c.name}>{optionText(c)}</option>)}
          </optgroup>
        )}
        {kind !== "opencode" && profiles.length > 0 && (
          <optgroup label={t("Provider profiles")}>
            {profiles.map((c) => <option key={c.name} value={PROFILE + c.name}>{optionText(c)}</option>)}
          </optgroup>
        )}
        {kind === "opencode" && opencodeProfiles.length > 0 && (
          <optgroup label={t("OpenCode profiles")}>
            {opencodeProfiles.map((c) => <option key={c.name} value={OPENCODE + c.name}>{optionText(c)}</option>)}
          </optgroup>
        )}
      </SelectBox>
      {selected && <span className="min-w-0 text-meta text-sol-text-dim">{t("A machine without it refuses the run")}</span>}
    </>
  );
}
