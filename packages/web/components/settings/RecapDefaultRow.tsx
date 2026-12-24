"use client";

import { useRecapDefault } from "../../hooks/useRecapSettings";
import { useAnyWorkspaceFeature } from "../../lib/teamFeatures";
import { useT } from "../../hooks/useI18n";
import { RECAP_MIN_OPTIONS, type RecapMode } from "../../lib/recapSetting";
import { SettingsOptionGroup, SettingsRow } from "./ui";

/** Settings: when the "Since you looked" tile shows by default. A session's own
 *  choice, in its menu, wins over this. */
export function RecapDefaultRow() {
  const enabled = useAnyWorkspaceFeature("session_recap");
  const t = useT();
  const { mode, min, setMode, setMin } = useRecapDefault();
  if (!enabled) return null;
  return (
    <>
      <SettingsRow label={t("Since you looked")}>
        <SettingsOptionGroup
          variant="pill"
          label={t("Since you looked")}
          value={mode}
          onChange={(v) => setMode(v as RecapMode)}
          options={[
            { value: "always", label: t("Always") },
            { value: "min", label: t("From N new") },
            { value: "off", label: t("Off") },
          ]}
        />
      </SettingsRow>
      {mode === "min" && (
        <SettingsRow label={t("New messages")}>
          <SettingsOptionGroup
            variant="pill"
            label={t("New messages")}
            value={String(min)}
            onChange={(v) => setMin(Number(v))}
            options={[...new Set([...RECAP_MIN_OPTIONS, min])].sort((a, b) => a - b).map((n) => ({ value: String(n), label: `${n}+` }))}
          />
        </SettingsRow>
      )}
    </>
  );
}
