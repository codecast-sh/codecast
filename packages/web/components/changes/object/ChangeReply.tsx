"use client";
// The change's one reply box (docs/architecture/changes.md CH12): it sends to the session shipping it. That session may
// have written several, so the message names this one.
import { useRef, useState } from "react";
import Link from "next/link";
import { ArrowUp } from "lucide-react";
import { useT } from "../../../hooks/useI18n";
import { refuseSignedOutSend } from "../../../lib/signInToSend";
import type { CodeChangeSession } from "@codecast/shared/contracts/codeChange";
import { useInboxStore } from "../../../store/inboxStore";
import { Button } from "../../ui/button";

export function ChangeReply({ to, change }: { to: CodeChangeSession; change: { short_id: string; title: string; checkout_key?: string } }) {
  const t = useT();
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const name = to.title?.trim() || to.short_id || t("its session");
  const said = text.trim();
  const send = () => {
    if (!said || refuseSignedOutSend()) return;
    const store = useInboxStore.getState();
    const content = `@[${change.title.replace(/[[\]]/g, "")} ${change.short_id}]\n\n${said}`;
    const id = store.addOptimisticMessage(to.conversation_id, content);
    store.sendMessage(to.conversation_id, content, undefined, id, undefined, said);
    setText("");
    setSent(true);
    box.current?.focus();
  };
  return (
    <form className="cho-reply" onSubmit={(e) => { e.preventDefault(); send(); }} data-change-reply={to.conversation_id}>
      <textarea
        ref={box}
        value={text}
        rows={1}
        // A checkout pass has several sessions, so it says which one hears this.
        placeholder={change.checkout_key ? t("Message {name}", { name }) : t("Message its session")}
        aria-label={t("Message its session, {name}", { name })}
        onChange={(e) => { setText(e.target.value); setSent(false); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
      />
      <span role="status" className="cho-sent">{sent ? <Link href={`/conversation/${to.conversation_id}`}>{t("Sent")}</Link> : null}</span>
      <Button type="submit" size="icon-sm" variant={said ? "primary" : "ghost"} disabled={!said} aria-label={t("Send")}><ArrowUp aria-hidden /></Button>
    </form>
  );
}
