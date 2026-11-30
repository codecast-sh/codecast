import { useRef, useState } from "react";
import { bridge } from "../../lib/desktop";
import { isMac } from "../../shortcuts/registry";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { KeyCap } from "../KeyCap";

const EMOJI_GRAPHEME = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;

/** The first emoji in what the picker field received, whole (a ZWJ family, a
 *  flag, a skin tone stays one reaction), or null while only text has landed. */
export function firstEmoji(text: string): string | null {
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (EMOJI_GRAPHEME.test(segment)) return segment;
  }
  return null;
}

/** Every reaction past the toolbar's few comes from the OS's own emoji picker,
 *  not one we draw. That picker types into the focused field, so this is a
 *  field: the desktop shell opens the picker on it (app.showEmojiPanel), a
 *  browser cannot and shows the shortcut that does, and the first emoji to land
 *  is the reaction. */
export function ReactionEmojiField({ onPick }: { onPick: (emoji: string) => void }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [nativePanel, setNativePanel] = useState(false);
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
      {!nativePanel && (
        <span className="ch-emoji-field-keys">
          {isMac ? (
            <>
              <KeyCap size="xs">⌃</KeyCap>
              <KeyCap size="xs">⌘</KeyCap>
              <KeyCap size="xs">Space</KeyCap>
            </>
          ) : (
            <>
              <KeyCap size="xs">Win</KeyCap>
              <KeyCap size="xs">.</KeyCap>
            </>
          )}
        </span>
      )}
    </div>
  );
}
