"use client";
// Where a project's icon is set: the mark in its page header opens this. It is
// the Claude profile looks picker (the same icon strip and palette, from
// settings/ProfileLookPickers) plus the two things a project can wear that a
// profile cannot, an emoji and an uploaded image, and a way back to the
// default diamond. Every pick is a local-first updateProject: the mark repaints
// in the same tick and the write rides the dispatch. An upload is the one wait,
// because the write needs the stored file's id.
import { useState } from "react";
import { useConvex } from "convex/react";
import { toast } from "sonner";
import { ImagePlus } from "lucide-react";
import { firstProjectEmoji, parseProjectIcon, PROJECT_ICON_IMAGE_TYPES } from "@codecast/shared/contracts/projectIcon";
import { CLAUDE_PROFILE_COLORS, type ClaudeProfileColor } from "@codecast/shared/contracts/claudeProfileLook";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Input } from "../ui/input";
import { ProfileColorRadios, ProfileIconRadios } from "../settings/ProfileLookPickers";
import { ProjectMark } from "./ProjectMark";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { browserIconFileDeps, prepareProjectIconFile } from "../../lib/projectIconFile";
import { uploadBlobToStorage } from "../../lib/uploadBlob";

type PickerProject = { _id: string; title?: string; color?: string; icon?: string };

const asProfileColor = (c: string | undefined): ClaudeProfileColor | null => (CLAUDE_PROFILE_COLORS as readonly string[]).includes(c ?? "") ? (c as ClaudeProfileColor) : null;

export function ProjectIconPicker({ project, markClassName }: { project: PickerProject; markClassName?: string }) {
  const t = useT();
  const convex = useConvex();
  const updateProject = useInboxStore((s) => s.updateProject);
  const [emoji, setEmoji] = useState("");
  const [uploading, setUploading] = useState(false);
  const parsed = parseProjectIcon(project.icon);
  const set = (fields: { icon?: string; color?: string }) => updateProject(project._id, fields);

  const saveEmoji = () => {
    const found = firstProjectEmoji(emoji);
    if (!found) return;
    set({ icon: `emoji:${found}` });
    setEmoji("");
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const prepared = await prepareProjectIconFile(file, browserIconFileDeps);
      if (!prepared.ok) { toast.error(prepared.error); return; }
      const storageId = await uploadBlobToStorage(convex, prepared.blob, prepared.type);
      if (!storageId) { toast.error(t("The upload failed")); return; }
      set({ icon: `img:${storageId}` });
    } finally {
      setUploading(false);
    }
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={t("Change project icon")} data-project-glyph data-project-icon-trigger className="inline-flex shrink-0 items-center justify-center rounded-md p-1 -m-1 hover:bg-sol-bg-alt/70">
          <ProjectMark icon={project.icon} color={project.color} title={project.title} size="head" className={markClassName} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-auto max-w-[19rem] flex-col gap-2 p-2" data-project-icon-picker>
        <ProfileIconRadios label={t("Icon")} picked={parsed?.kind === "glyph" ? parsed.icon : undefined} color={asProfileColor(project.color)} onPick={(icon) => set({ icon: icon ? `glyph:${icon}` : "" })} />
        <ProfileColorRadios label={t("Color")} color={project.color ?? null} onPick={(color) => set({ color })} />
        <div className="flex items-center gap-2">
          <Input
            aria-label={t("Emoji")}
            value={emoji}
            onChange={(e) => setEmoji(e.target.value)}
            onBlur={saveEmoji}
            onKeyDown={(e) => { if (e.key === "Enter") saveEmoji(); }}
            placeholder={t("Emoji")}
            maxLength={16}
            className="h-7 w-20 bg-transparent px-2 text-meta border-sol-border"
          />
          <label className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-meta text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text">
            <ImagePlus className="h-3.5 w-3.5" aria-hidden />
            {uploading ? t("Uploading") : t("Upload")}
            <input
              type="file"
              hidden
              disabled={uploading}
              accept={[...PROJECT_ICON_IMAGE_TYPES, "image/svg+xml"].join(",")}
              onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; void upload(file); }}
            />
          </label>
          {parsed && (
            <button type="button" onClick={() => set({ icon: "" })} className="ml-auto h-7 rounded-md px-2 text-meta text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text">
              {t("Default")}
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
