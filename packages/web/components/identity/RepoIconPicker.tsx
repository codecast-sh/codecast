"use client";
// Where a repo's icon is changed: the same picks a project's icon has (a glyph
// from the profile icon set, an emoji, an uploaded image, SVG rasterized in the
// browser) plus the two ways back, the plain letter tile and the daemon's
// guess. Opened from a session's menu in a cursor popover. Every pick is the
// local-first setRepoIcon: the tile repaints in the same tick, and the choice
// is the viewer's own, so a teammate's icon for the repo never changes with it.
import { repoIconView } from "@codecast/shared/contracts/repoIcon";
import { ProfileIconRadios } from "../settings/ProfileLookPickers";
import { IconEmojiUpload } from "../projects/IconEmojiUpload";
import { RepoIconMark } from "./RepoIconMark";
import { useRepoIconIndex } from "../../hooks/useRepoIcon";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { repoKeyOfSession } from "../../lib/repoIconRows";
import { cn } from "../../lib/utils";

export function RepoIconPicker({ session, onDone }: { session: { git_remote_url?: unknown }; onDone?: () => void }) {
  const t = useT();
  const key = repoKeyOfSession(session);
  const index = useRepoIconIndex();
  const viewerId = useInboxStore((s) => s.currentUser?._id);
  const setRepoIcon = useInboxStore((s) => s.setRepoIcon);
  if (!key) return null;
  const own = (index.get(key) ?? []).find((r) => String(r.user_id) === String(viewerId));
  const view = repoIconView(own);
  const pickedGlyph = view.kind === "pick" && view.icon.kind === "glyph" ? view.icon.icon : undefined;
  const set = (choice: string) => setRepoIcon(key, choice);
  const choice = own?.choice ?? "guess";
  const chip = "h-7 rounded-md px-2 text-meta hover:bg-sol-bg-alt hover:text-sol-text";
  return (
    <div className="flex w-[19rem] max-w-full flex-col gap-2 p-2" data-repo-icon-picker>
      <ProfileIconRadios label={t("Icon")} picked={pickedGlyph} color={null} onPick={(icon) => set(icon ? `glyph:${icon}` : "guess")} />
      <IconEmojiUpload onPick={set} onDefault={() => set("guess")} defaultLabel={t("Default")} showDefault={false} />
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => { set("letter"); onDone?.(); }} aria-pressed={choice === "letter"} className={cn(chip, choice === "letter" ? "bg-sol-bg-alt text-sol-text" : "text-sol-text-muted")}>
          {t("Letter tile")}
        </button>
        {own?.has_guess && (
          <button type="button" onClick={() => { set("guess"); onDone?.(); }} aria-pressed={choice === "guess"} className={cn(chip, "inline-flex items-center gap-1.5", choice === "guess" ? "bg-sol-bg-alt text-sol-text" : "text-sol-text-muted")}>
            {own.guess_image && <span className="inline-flex h-4 w-4"><RepoIconMark view={{ kind: "guess", storageId: own.guess_image }} size={16} /></span>}
            {t("From the repo")}
          </button>
        )}
      </div>
    </div>
  );
}
