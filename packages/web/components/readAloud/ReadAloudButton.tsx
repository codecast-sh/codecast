// Read aloud on one agent message: the hover toolbar's button and the context
// menu's item. Drawn only once the person has turned Read aloud on in
// Settings › Voice. While this message is the one playing the button is Stop.
// The words come from the stored message (shared speakableText), so code and
// tool output are never read.
import { Square, Volume2 } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useMountEffect } from "../../hooks/useMountEffect";
import { CtxItem } from "../ui/context-menu";
import { TOOLBAR_BTN } from "../conversation/toolbarStyles";
import { recheckReadAloudPlace, toggleReadAloud, useReadAloudMode, useReadingThis } from "../../lib/readAloud/useReadAloud";

type Props = { conversationId: string | undefined; messageId: string; content: string | undefined };

function Toolbar({ conversationId, messageId, content }: Props) {
  const t = useT();
  const playing = useReadingThis(messageId);
  // Gone with its place: a read pressed in a surface that closes stops with it.
  useMountEffect(() => recheckReadAloudPlace);
  if (!conversationId) return null;
  const label = playing ? t("Stop reading") : t("Read aloud");
  return (
    <button onClick={(e) => toggleReadAloud({ conversationId, messageId, content, playing, from: e.currentTarget })} className={TOOLBAR_BTN} title={label} aria-label={label} aria-pressed={playing}>
      {playing ? <Square className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
    </button>
  );
}

function MenuItem({ conversationId, messageId, content }: Props) {
  const t = useT();
  const playing = useReadingThis(messageId);
  if (!conversationId) return null;
  return (
    <CtxItem icon={playing ? Square : Volume2} onSelect={() => toggleReadAloud({ conversationId, messageId, content, playing })}>
      {playing ? t("Stop reading") : t("Read aloud")}
    </CtxItem>
  );
}

/** The toolbar button, or nothing while Read aloud is off. */
export function ReadAloudButton(props: Props) {
  return useReadAloudMode() ? <Toolbar {...props} /> : null;
}

/** The context menu's item, or nothing while Read aloud is off. */
export function ReadAloudMenuItem(props: Props) {
  return useReadAloudMode() ? <MenuItem {...props} /> : null;
}
