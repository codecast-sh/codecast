"use client";
// What a repo's icon looks like inside a session tile: the daemon's guessed
// image (a small PNG in Convex storage, drawn as a picture and nothing else,
// like a project's uploaded icon), or the person's pick (a glyph in the tile's
// ink, an emoji, an uploaded image). One place for every kind, the way
// ProjectMark is for a project.
import type { RepoIconView } from "@codecast/shared/contracts/repoIcon";
import { ClaudeProfileGlyph } from "../ClaudeProfileGlyph";
import { useStorageImageUrl } from "../../hooks/useStorageImageUrl";

function Picture({ src }: { src: string }) {
  // An <img>, never markup: whatever the bytes are, the browser draws them as a picture.
  return <img src={src} alt="" draggable={false} data-repo-icon="image" className="h-full w-full rounded-[4px] object-contain" />;
}

function StoredPicture({ storageId, fallback }: { storageId: string; fallback: React.ReactNode }) {
  const url = useStorageImageUrl(storageId);
  return typeof url === "string" ? <Picture src={url} /> : <>{fallback}</>;
}

/** Fills its parent (the tile). `fallback` draws while an uploaded image resolves or when it is gone. */
export function RepoIconMark({ view, size, fallback = null }: { view: Exclude<RepoIconView, { kind: "letter" }>; size: number; fallback?: React.ReactNode }) {
  if (view.kind === "guess") return <StoredPicture storageId={view.storageId} fallback={fallback} />;
  const icon = view.icon;
  if (icon.kind === "image") return <StoredPicture storageId={icon.storageId} fallback={fallback} />;
  if (icon.kind === "emoji") {
    return <span aria-hidden data-repo-icon="emoji" className="leading-none" style={{ fontSize: Math.round(size * 0.6) }}>{icon.emoji}</span>;
  }
  return <ClaudeProfileGlyph icon={icon.icon} mono className="h-[62%] w-[62%]" />;
}
