import { useRef, useState } from "react";
import { bridge } from "../../lib/desktop";
import { firstEmoji } from "../../lib/firstEmoji";
import { visitorPlatform, type VisitorPlatform } from "../../lib/visitorPlatform";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { KeyCap } from "../KeyCap";

/** The keys that open the OS emoji picker, where there are some to press. A
 *  phone has the emoji keyboard and Linux has no one shortcut, so no hint. */
const PICKER_KEYS: Partial<Record<VisitorPlatform, string[]>> = { mac: ["⌃", "⌘", "Space"], windows: ["Win", "."] };

/** Every reaction past the toolbar's few comes from the OS's own emoji picker,
 *  not one we draw. That picker types into the focused field, so this is a
 *  field, kept focused and invisible: the OS panel is the whole picker, and a
 *  visible box beside it read as a search that filtered nothing. The desktop
 *  shell opens the panel on it (app.showEmojiPanel); a browser cannot and shows
 *  the shortcut that does. Only where there is neither (a phone, Linux) does
 *  the field show, to type or paste into. The first emoji to land is the
 *  reaction. */
export function ReactionEmojiField({ onPick }: { onPick: (emoji: string) => void }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Assumed while the shell's answer is on its way, so the desktop app never
  // flashes the key hint; an older shell without the handler rejects, and the
  // hint appears.
  const [nativePanel, setNativePanel] = useState(() => !!bridge("call"));
  const keys = nativePanel ? undefined : PICKER_KEYS[visitorPlatform()];
  const hidden = nativePanel || !!keys;
  useWatchEffect(() => {
    inputRef.current?.focus();
    bridge("call")?.<boolean>("showEmojiPanel").then((ok) => setNativePanel(!!ok), () => setNativePanel(false));
  }, []);
  return (
    <div
      className={nativePanel ? "ch-emoji-field" : "ch-emoji-field ch-emoji-field-shown"}
      // A press on the hint box would take focus to the page, and an invisible
      // field cannot be clicked back into: the OS picker would then have
      // nothing to type into.
      onMouseDown={(e) => {
        if (hidden) e.preventDefault();
      }}
    >
      <input
        ref={inputRef}
        className={hidden ? "ch-emoji-field-input ch-emoji-field-input-hidden" : "ch-emoji-field-input"}
        aria-label="React with an emoji"
        placeholder="Pick an emoji"
        onInput={(e) => {
          const emoji = firstEmoji(e.currentTarget.value);
          if (emoji) onPick(emoji);
        }}
      />
      {keys && (
        <span className="ch-emoji-field-keys">
          {keys.map((k) => <KeyCap key={k} size="xs">{k}</KeyCap>)}
        </span>
      )}
    </div>
  );
}
