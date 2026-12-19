"use client";
// Where a project's icon is set: the mark in its page header opens this. It is
// the Claude profile looks picker (the same icon strip and palette, from
// settings/ProfileLookPickers) plus the two things a project can wear that a
// profile cannot, an emoji and an uploaded image (IconEmojiUpload), and a way
// back to the default diamond. Every pick is a local-first updateProject: the
// mark repaints in the same tick and the write rides the dispatch.
import { parseProjectIcon } from "@codecast/shared/contracts/projectIcon";
import { CLAUDE_PROFILE_COLORS, type ClaudeProfileColor } from "@codecast/shared/contracts/claudeProfileLook";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ProfileColorRadios, ProfileIconRadios } from "../settings/ProfileLookPickers";
import { IconEmojiUpload } from "./IconEmojiUpload";
import { ProjectMark } from "./ProjectMark";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";

type PickerProject = { _id: string; title?: string; color?: string; icon?: string };

const asProfileColor = (c: string | undefined): ClaudeProfileColor | null => (CLAUDE_PROFILE_COLORS as readonly string[]).includes(c ?? "") ? (c as ClaudeProfileColor) : null;

export function ProjectIconPicker({ project, markClassName }: { project: PickerProject; markClassName?: string }) {
  const t = useT();
  const updateProject = useInboxStore((s) => s.updateProject);
  const parsed = parseProjectIcon(project.icon);
  const set = (fields: { icon?: string; color?: string }) => updateProject(project._id, fields);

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
        <IconEmojiUpload onPick={(icon) => set({ icon })} onDefault={() => set({ icon: "" })} defaultLabel={t("Default")} showDefault={!!parsed} />
      </PopoverContent>
    </Popover>
  );
}
