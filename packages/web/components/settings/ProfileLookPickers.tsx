import { cn } from "../../lib/utils";
import { colorBgClassMap } from "../TeamIcon";
import { ClaudeProfileGlyph } from "../ClaudeProfileGlyph";
import { CLAUDE_PROFILE_COLORS, CLAUDE_PROFILE_ICON_LABELS, CLAUDE_PROFILE_ICONS, type ClaudeProfileColor } from "@codecast/shared/contracts/claudeProfileLook";

/** The icon set as a radio strip: the picked icon shows in `color`, the rest
 *  in muted ink, and picking the one already picked clears it (onPick gets ""). A
 *  Claude profile's look and a project's icon both pick from this strip. */
export function ProfileIconRadios({ label, picked, color, onPick }: { label: string; picked: string | undefined; color: ClaudeProfileColor | null; onPick: (icon: string) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-0.5">
      {CLAUDE_PROFILE_ICONS.map((icon) => {
        const selected = picked === icon;
        return (
          <button
            key={icon}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={CLAUDE_PROFILE_ICON_LABELS[icon]}
            onClick={() => onPick(selected ? "" : icon)}
            className={cn("rounded-md p-1.5", selected ? "bg-sol-bg-alt ring-1 ring-sol-border" : "hover:bg-sol-bg-alt")}
          >
            <ClaudeProfileGlyph icon={icon} color={selected ? color : null} className={cn("h-3.5 w-3.5", !selected && "text-sol-text-muted")} />
          </button>
        );
      })}
    </div>
  );
}

/** The palette as a radio strip; picking the color already picked clears it (onPick gets ""). */
export function ProfileColorRadios({ label, color, onPick }: { label: string; color: string | null; onPick: (color: string) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex gap-1">
      {CLAUDE_PROFILE_COLORS.map((name) => (
        <button
          key={name}
          type="button"
          role="radio"
          aria-checked={color === name}
          aria-label={name}
          onClick={() => onPick(color === name ? "" : name)}
          className="rounded-full p-1"
        >
          <span className={cn("block h-3.5 w-3.5 rounded-full", colorBgClassMap[name], color === name && "ring-2 ring-sol-text ring-offset-1 ring-offset-sol-card")} />
        </button>
      ))}
    </div>
  );
}
