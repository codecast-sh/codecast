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
 *  field: the desktop shell opens the picker on it (app.showEmojiPanel), a
 *  browser cannot and shows the shortcut that does, and the first emoji to land
 *  is the reaction. */
export function ReactionEmojiField({ onPick }: { onPick: (emoji: string) => void }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [nativePanel, setNativePanel] = useState(false);
  const keys = PICKER_KEYS[visitorPlatform()];
  const openPanel = () => {
    const call = bridge("call");
    if (!call) return;
    call<boolean>("showEmojiPanel").then((ok) => setNativePanel(!!ok), () => {});
  };
  useWatchEffect(() => {
    inputRef.current?.focus();
    openPanel();
  }, []);
  return (
    <div className="ch-emoji-field">
      <input
        ref={inputRef}
        className="ch-emoji-field-input"
        aria-label="React with an emoji"
        placeholder="Pick an emoji"
        onClick={openPanel}
        onInput={(e) => {
          const emoji = firstEmoji(e.currentTarget.value);
          if (emoji) onPick(emoji);
        }}
      />
      {!nativePanel && keys && (
        <span className="ch-emoji-field-keys">
          {keys.map((k) => <KeyCap key={k} size="xs">{k}</KeyCap>)}
        </span>
      )}
    </div>
  );
}
