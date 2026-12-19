"use client";
// A project's mark, the one place the web draws it: the icon its people set
// (a glyph from the Claude profile icon set in the project's color, an emoji,
// or an uploaded image), else the colored diamond it has always been. Every
// surface that shows a project (its chip on a card, the inbox group header,
// the page header, the breadcrumb) draws this and nothing else. A stored icon
// that does not parse, and an image still resolving or gone, draw the default.
import { parseProjectIcon } from "@codecast/shared/contracts/projectIcon";
import { ClaudeProfileGlyph } from "../ClaudeProfileGlyph";
import { useStorageImageUrl } from "../../hooks/useStorageImageUrl";
import { projectDotClass, projectTextClass } from "../../lib/projectColors";
import { cn } from "../../lib/utils";
import { useInboxStore } from "../../store/inboxStore";

/** `chip` sits in a line of small text, `head` beside a title. */
export type ProjectMarkSize = "chip" | "head";
/** The default's shape: the project diamond, a round dot, or a rounded square. */
export type ProjectMarkShape = "diamond" | "dot" | "square";

const DOT: Record<ProjectMarkSize, string> = { chip: "w-1.5 h-1.5", head: "w-2 h-2" };
const BOX: Record<ProjectMarkSize, string> = { chip: "h-3 w-3 text-xs", head: "h-4 w-4 text-sm" };

function DefaultMark({ color, title, shape, size, className }: { color?: string; title?: string; shape: ProjectMarkShape; size: ProjectMarkSize; className?: string }) {
  const rounded = shape === "dot" ? "rounded-full" : shape === "square" ? "rounded-[2px]" : size === "head" ? "rotate-45 rounded-[2px]" : "rotate-45 rounded-[1px]";
  return <span aria-hidden data-project-icon="default" className={cn("shrink-0", DOT[size], rounded, projectDotClass({ color, title }), className)} />;
}

function ImageMark({ storageId, size, fallback, className }: { storageId: string; size: ProjectMarkSize; fallback: React.ReactNode; className?: string }) {
  const url = useStorageImageUrl(storageId);
  if (typeof url !== "string") return <>{fallback}</>;
  // An <img>, never markup: whatever the bytes are, the browser draws them as a picture.
  return <img src={url} alt="" draggable={false} data-project-icon="image" className={cn("shrink-0 rounded-[3px] object-cover", BOX[size].split(" ").slice(0, 2).join(" "), className)} />;
}

export function ProjectMark({ icon, color, title, shape = "diamond", size = "chip", className }: {
  /** `projects.icon` as stored. */
  icon?: string | null;
  color?: string | null;
  title?: string | null;
  shape?: ProjectMarkShape;
  size?: ProjectMarkSize;
  className?: string;
}) {
  const parsed = parseProjectIcon(icon);
  const project = { color: color || undefined, title: title || undefined };
  const fallback = <DefaultMark {...project} shape={shape} size={size} className={className} />;
  if (!parsed) return fallback;
  if (parsed.kind === "image") return <ImageMark storageId={parsed.storageId} size={size} fallback={fallback} className={className} />;
  if (parsed.kind === "emoji") {
    return <span aria-hidden data-project-icon="emoji" className={cn("inline-flex shrink-0 items-center justify-center overflow-hidden leading-none", BOX[size], className)}>{parsed.emoji}</span>;
  }
  return (
    <span aria-hidden data-project-icon="glyph" className={cn("inline-flex shrink-0 items-center justify-center", BOX[size], projectTextClass(project), className)}>
      <ClaudeProfileGlyph icon={parsed.icon} mono className="h-full w-full" />
    </span>
  );
}

/** A project's mark in the inbox's By project group header, by the project's
 *  id (the header has the id, not the row). A project with no icon keeps the
 *  header's own teal dot, as before. It subscribes to the three strings the
 *  mark draws, so a stream of unrelated project edits wakes nothing. */
export function ProjectGroupMark({ id }: { id: string }) {
  const icon = useInboxStore((s) => s.projects[id]?.icon);
  const color = useInboxStore((s) => s.projects[id]?.color);
  const title = useInboxStore((s) => s.projects[id]?.title);
  if (!parseProjectIcon(icon)) return <span aria-hidden className="flex text-teal-400"><span className="h-1.5 w-1.5 rounded-full bg-current" /></span>;
  return <ProjectMark icon={icon} color={color} title={title} />;
}
