"use client";
// "Repo icon" in a session's menu: opens the repo icon picker where the menu
// stood. Offered only for a session whose checkout has a remote, the one thing
// a repo icon is keyed by.
import { ImageIcon } from "lucide-react";
import { CtxItem } from "../ui/context-menu";
import { useT } from "../../hooks/useI18n";
import { repoKeyOfSession } from "../../lib/repoIconRows";

export function RepoIconMenuItem({ session, onOpen }: { session: { git_remote_url?: unknown }; onOpen: () => void }) {
  const t = useT();
  if (!repoKeyOfSession(session)) return null;
  return <CtxItem icon={ImageIcon} onSelect={onOpen}>{t("Repo icon")}</CtxItem>;
}
