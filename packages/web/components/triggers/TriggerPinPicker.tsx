"use client";

import { useT } from "../../hooks/useI18n";
import { useTriggerPinChoices } from "../../hooks/useTriggerPinChoices";
import { SelectBox } from "../ui/select-box";
import type { PinChoice } from "../../lib/triggerPicks";
import type { TriggerPin } from "../../app/triggers/triggerFormCheck";

const ACCOUNT = "account:";
const PROFILE = "profile:";

const valueOf = (pin: TriggerPin) => (pin.cc_account ? ACCOUNT + pin.cc_account : pin.claude_profile ? PROFILE + pin.claude_profile : "");
const pinOfValue = (value: string): TriggerPin => (value.startsWith(ACCOUNT) ? { cc_account: value.slice(ACCOUNT.length) } : value.startsWith(PROFILE) ? { claude_profile: value.slice(PROFILE.length) } : {});

/** Who pays for a trigger's runs: the machine's own login, one of the Claude accounts, or one of the provider profiles.
 *  One control, so choosing one drops the other. A machine that lacks the choice refuses the run, which the line under
 *  it says. `held` is the pin the trigger already has, so it stays a choice when no machine reports it now. */
export function TriggerPinPicker({ value, held, onChange }: { value: TriggerPin; held: TriggerPin; onChange: (pin: TriggerPin) => void }) {
  const t = useT();
  // Where the choice is missing, so a person sees it before a run is refused there.
  const optionText = (c: PinChoice) => {
    const note = !c.reported ? t("no machine has it now") : c.missingOn.length > 0 ? t("not on {machines}", { machines: c.missingOn.join(", ") }) : "";
    return note ? `${c.label} (${note})` : c.label;
  };
  const { accounts, profiles } = useTriggerPinChoices(held);
  const selected = value.cc_account ? accounts.find((c) => c.name === value.cc_account) : value.claude_profile ? profiles.find((c) => c.name === value.claude_profile) : undefined;
  const full = selected ? optionText(selected) : t("The machine's login");
  return (
    <>
      <SelectBox
        variant="bare"
        aria-label={t("Runs on")}
        title={full}
        value={valueOf(value)}
        onChange={(e) => onChange(pinOfValue(e.target.value))}
        wrapperClassName="min-w-0 max-w-full"
        className="min-w-0 truncate py-2"
      >
        <option value="">{t("The machine's login")}</option>
        {accounts.length > 0 && (
          <optgroup label={t("Claude accounts")}>
            {accounts.map((c) => <option key={c.name} value={ACCOUNT + c.name}>{optionText(c)}</option>)}
          </optgroup>
        )}
        {profiles.length > 0 && (
          <optgroup label={t("Provider profiles")}>
            {profiles.map((c) => <option key={c.name} value={PROFILE + c.name}>{optionText(c)}</option>)}
          </optgroup>
        )}
      </SelectBox>
      {selected && <span className="min-w-0 text-meta text-sol-text-dim">{t("A machine without it refuses the run")}</span>}
    </>
  );
}
