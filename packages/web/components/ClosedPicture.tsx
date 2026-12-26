// A closed picture on screen: the picture for people of its workspace, a grey
// box for everyone else. lib/closedPictures.ts holds the bytes.
import { type ImgHTMLAttributes, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useClosedPicture } from "../hooks/useClosedPicture";
import { useOnScreen } from "../hooks/useOnScreen";
import { useT } from "../hooks/useI18n";
import { closedPictureOf, type ClosedPicture } from "../lib/closedPictures";

const signInHref = () => `/login?return_to=${encodeURIComponent(window.location.pathname + window.location.search)}`;

/** What stands where a closed picture would be. The caption stays: the writer's words are part of the message, not of the picture. */
export function ClosedPictureBox({ picture, caption, address, onRetry }: { picture: ClosedPicture; caption?: string; address?: string; onRetry?: () => void }) {
  const t = useT();
  return (
    <span className="my-2 block max-w-md" data-closed-picture={picture.state} title={address}>
      <span className="flex min-h-24 flex-col items-center justify-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--sol-border)_50%,transparent)] bg-sol-bg-alt p-4 text-center text-xs text-sol-text-muted">
        <Lock className="h-4 w-4 opacity-60" aria-hidden />
        <span>{picture.state === "failed" ? t("This picture could not be loaded") : t("This picture is only for people in its workspace")}</span>
        {picture.state === "signed-out" && <a href={signInHref()} className="text-sol-blue hover:underline" onClick={(e) => e.stopPropagation()}>{t("Sign in")}</a>}
        {picture.state === "failed" && onRetry && (
          <button type="button" className="text-sol-blue hover:underline" onClick={(e) => { e.stopPropagation(); onRetry(); }}>{t("Try again")}</button>
        )}
      </span>
      {caption && <span className="mt-1 block text-meta leading-snug text-sol-text-muted">{caption}</span>}
    </span>
  );
}

type PictureImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & { src: string; /** A thumbnail: a lock alone where the box would not fit. */ small?: boolean };

/** An `<img>` that also draws closed pictures. An ordinary address passes straight through. */
export function PictureImg({ src, small, ...img }: PictureImgProps): ReactNode {
  const token = closedPictureOf(src);
  return token ? <ClosedImg {...img} token={token} address={src} small={small} /> : <img {...img} src={src} />;
}

function ClosedImg({ token, address, small, ...img }: Omit<PictureImgProps, "src"> & { token: string; address: string }) {
  const t = useT();
  const [onScreen, watch] = useOnScreen();
  const { picture, retry } = useClosedPicture(token, onScreen);
  if (picture.state === "ready") return <img {...img} src={picture.url} />;
  if (small || picture.state === "loading") {
    return (
      <span ref={watch} className={`flex items-center justify-center bg-sol-bg-alt text-sol-text-dim ${small ? img.className ?? "" : "min-h-24 min-w-24 rounded"}`} title={picture.state === "loading" ? undefined : t("This picture is only for people in its workspace")}>
        {picture.state !== "loading" && <Lock className="h-3.5 w-3.5 opacity-60" aria-hidden />}
      </span>
    );
  }
  return <ClosedPictureBox picture={picture} address={address} onRetry={retry} />;
}

/** In the share dialog of a session with a public link: how many of its pictures that link does not show. */
export function ClosedPicturesNote({ conversationId }: { conversationId: Id<"conversations"> }) {
  const t = useT();
  const { data: count } = useQueryNoThrow(api.closedPictures.countIn, { conversation_id: conversationId });
  if (!count) return null;
  return (
    <p className="flex items-start gap-1.5 pt-1 text-xs text-sol-text-muted">
      <Lock className="mt-0.5 h-3 w-3 shrink-0 opacity-60" aria-hidden />
      {count >= 100
        ? t("100 or more pictures stay closed: people with only the link see a grey box in their place.")
        : t("{count, plural, one {1 picture stays closed: people with only the link see a grey box in its place.} other {# pictures stay closed: people with only the link see grey boxes in their place.}}", { count })}
    </p>
  );
}
