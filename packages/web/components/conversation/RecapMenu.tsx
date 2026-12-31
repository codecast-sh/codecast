"use client";

import { ListRestart } from "lucide-react";
import { useRecapSettings, useSessionRecapEnabled } from "../../hooks/useRecapSettings";
import { useT } from "../../hooks/useI18n";
import type { RecapSessionChoice } from "../../lib/recapSetting";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "../ui/dropdown-menu";

/** The session menu's "Since you looked" submenu: this session's own choice,
 *  which wins over the person's default in both directions. */
export function RecapSessionSubmenu({ conversationId }: { conversationId: string }) {
  const enabled = useSessionRecapEnabled(conversationId);
  const t = useT();
  const { prefs, setSessionChoice } = useRecapSettings(conversationId);
  if (!enabled) return null;
  const choices: Array<{ value: RecapSessionChoice; label: string }> = [
    { value: "default", label: t("Use my default") },
    { value: "always", label: t("Always for this session") },
    { value: "off", label: t("Off for this session") },
  ];
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-recap-menu>
        <ListRestart className="w-3.5 h-3.5 mr-2" />
        {t("Since you looked")}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-[14rem]">
        <DropdownMenuRadioGroup value={prefs.session} onValueChange={(v) => setSessionChoice(v as RecapSessionChoice)}>
          {choices.map((c) => (
            <DropdownMenuRadioItem key={c.value} value={c.value} onSelect={(e) => e.preventDefault()}>{c.label}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
