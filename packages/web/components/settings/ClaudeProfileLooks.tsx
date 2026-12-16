import { useState } from "react";
import { Input } from "../ui/input";
import { cn } from "../../lib/utils";
import { useInboxStore } from "../../store/inboxStore";
import { colorBgClassMap } from "../TeamIcon";
import { ClaudeProfileGlyph } from "../ClaudeProfileGlyph";
import {
  CLAUDE_PROFILE_COLORS,
  CLAUDE_PROFILE_ICON_LABELS,
  CLAUDE_PROFILE_ICONS,
  CLAUDE_PROFILE_NAME_MAX,
  claudeProfilesWithLooks,
  type ClaudeProfileLookChange,
} from "@codecast/shared/contracts/claudeProfileLook";
import type { Device } from "../../lib/deviceRow";

type ProfileRow = ReturnType<typeof claudeProfilesWithLooks>[number];

/** One profile: its icon in its color, a name field (the id until named), the
 *  icon set and the palette. A pick or a blur saves it. */
function ProfileLookRow({ deviceId, p, stored }: { deviceId: string; p: ProfileRow; stored: { name?: string; icon?: string; color?: string } }) {
  const setLook = useInboxStore((s) => s.setClaudeProfileLook);
  const storedName = stored.name ?? "";
  const [value, setValue] = useState(storedName);
  const [committed, setCommitted] = useState(storedName);
  if (storedName !== committed && value === committed) {
    setCommitted(storedName);
    setValue(storedName);
  }
  const save = (change: ClaudeProfileLookChange) => setLook(deviceId, p.id, change);
  const saveName = () => {
    const next = value.replace(/\s+/g, " ").trim();
    if (next === committed) return;
    setCommitted(next);
    setValue(next);
    save({ name: next });
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <ClaudeProfileGlyph icon={p.icon} color={p.color} className="h-4 w-4" />
      <Input
        aria-label={`Name of ${p.id}`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={saveName}
        onKeyDown={(e) => {
          if (e.key === "Enter") saveName();
          if (e.key === "Escape") setValue(committed);
        }}
        placeholder={p.id}
        maxLength={CLAUDE_PROFILE_NAME_MAX}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className="h-7 w-40 px-2 text-meta bg-transparent border-sol-border"
      />
      <div role="radiogroup" aria-label={`Icon of ${p.id}`} className="flex flex-wrap gap-0.5">
        {CLAUDE_PROFILE_ICONS.map((icon) => {
          const selected = stored.icon === icon;
          return (
            <button
              key={icon}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={CLAUDE_PROFILE_ICON_LABELS[icon]}
              onClick={() => save({ icon: selected ? "" : icon })}
              className={cn("rounded-md p-1.5", selected ? "bg-sol-bg-alt ring-1 ring-sol-border" : "hover:bg-sol-bg-alt")}
            >
              <ClaudeProfileGlyph icon={icon} color={selected ? p.color : null} className={cn("h-3.5 w-3.5", !selected && "text-sol-text-muted")} />
            </button>
          );
        })}
      </div>
      <div role="radiogroup" aria-label={`Color of ${p.id}`} className="flex gap-1">
        {CLAUDE_PROFILE_COLORS.map((color) => (
          <button
            key={color}
            type="button"
            role="radio"
            aria-checked={p.color === color}
            aria-label={color}
            onClick={() => save({ color: p.color === color ? "" : color })}
            className="rounded-full p-1"
          >
            <span className={cn("block h-3.5 w-3.5 rounded-full", colorBgClassMap[color], p.color === color && "ring-2 ring-sol-text ring-offset-1 ring-offset-sol-card")} />
          </button>
        ))}
      </div>
    </div>
  );
}

/** A machine's Claude provider profiles, one editable row each (Settings > Devices). */
export function ClaudeProfileLooks({ d }: { d: Pick<Device, "device_id" | "claude_profiles" | "claude_profile_looks"> }) {
  const rows = claudeProfilesWithLooks(d);
  if (rows.length === 0) return null;
  return (
    <div className="mt-3">
      <div className="text-meta text-sol-text-muted">Claude profiles</div>
      {rows.map((p) => (
        <ProfileLookRow key={p.id} deviceId={d.device_id} p={p} stored={d.claude_profile_looks?.[p.id] ?? {}} />
      ))}
    </div>
  );
}
