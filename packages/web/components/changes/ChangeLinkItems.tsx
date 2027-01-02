"use client";
// What the right-click menu of any link adds when the link is a change's (docs/architecture/changes.md CH13): its id and
// its branch to copy, and sending it to chat. Every place a change is named is such a link, so this is its one menu.
// Read once as the menu opens: a menu lives for seconds.
import { Copy, Forward, GitBranch } from "lucide-react";
import { toast } from "sonner";
import { useT } from "../../hooks/useI18n";
import { useTeamFeature } from "../../lib/teamFeatures";
import { codeChangeInStore, type CodeChangeState } from "../../lib/changes/inStore";
import { changeOfPath } from "../../lib/changes/reference";
import { openForwardToChat } from "../../lib/forwardToChat";
import { copyToClipboard, shareOrigin } from "../../lib/utils";
import { useInboxStore } from "../../store/inboxStore";
import { CtxItem } from "../ui/context-menu";

export function ChangeLinkItems({ href }: { href: string }) {
  const t = useT();
  const chatOn = useTeamFeature("chat");
  const id = changeOfPath(href);
  if (!id) return null;
  const change = codeChangeInStore(useInboxStore.getState() as unknown as CodeChangeState, id);
  const copy = (text: string, said: string) => void copyToClipboard(text).then(() => toast.success(said));
  return (
    <>
      <CtxItem icon={Copy} onSelect={() => copy(id, t("Copied {id}", { id }))}>{t("Copy ID")}</CtxItem>
      {change?.branch ? <CtxItem icon={GitBranch} onSelect={() => copy(change.branch!, t("Branch name copied"))}>{t("Copy branch name")}</CtxItem> : null}
      {chatOn ? <CtxItem icon={Forward} onSelect={() => openForwardToChat({ url: `${shareOrigin()}/changes/${id}`, label: change?.title ?? id })}>{t("Send to chat…")}</CtxItem> : null}
    </>
  );
}
