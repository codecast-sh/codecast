"use client";
// One published-artifact card in the /artifacts gallery. Pure presentation —
// the row shape is whatever api.artifacts.listForWeb returns (see
// packages/convex/convex/artifacts.ts toCliRow + listForWeb extras).

import { copyToClipboard } from "../../lib/utils";
import { AvatarImg } from "../../lib/avatarCache";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { toast } from "sonner";
import {
  Copy,
  ExternalLink,
  Eye,
  Lock,
  Mail,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Settings2,
  Timer,
  Trash2,
  User,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { ContextMenu, useContextMenu, CtxItem, CtxHeader, CtxSeparator } from "../ui/context-menu";
import { ForwardCtxItem } from "../menus/ObjectContextMenus";
import { EntityIdPill } from "../EntityIdPill";
import { PageThumb } from "../PageThumb";
import { relativeTime, withEditParam } from "./artifactCardUtils";
import { pageOpenUrl } from "../../lib/publishedPageUrls";
import { useState } from "react";
import { useInboxStore } from "../../store/inboxStore";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { PAGE_REACHES, permanentDeleteLedger, regulatedTeam } from "../consequential/deletionLedgers";
import { useInstallAsApp } from "../../hooks/useInstalledApps";
import { InstallAsAppItem, InstallHandoff } from "../installedApps/InstallAsApp";

export type ArtifactRow = {
  slug: string;
  title: string;
  source_path?: string;
  size: number;
  version: number;
  kind: string;
  session_short_id: string | null;
  created_at: number;
  updated_at: number;
  url: string;
  manage_url: string | null;
  edit_url: string | null;
  mine: boolean;
  workspace?: string;
  author_id?: string;
  author: { name: string | null; image: string | null } | null;
  can_team_edit: boolean;
  team_gate?: string | null;
  has_password?: boolean;
  email_gate?: boolean;
  /** Published with a decision card: opens only for the people who can read that card. */
  card_only?: boolean;
  expires_at?: number | null;
  edit_mode?: string;
  has_thumb: boolean;
  views: number;
  last_viewed_at: number | null;
  comments_open: number;
};

const KIND_GLYPH: Record<string, { glyph: string; cls: string; label: string }> = {
  html: { glyph: "</>", cls: "text-sol-cyan bg-sol-cyan/10", label: "html" },
  markdown: { glyph: "¶", cls: "text-sol-violet bg-sol-violet/10", label: "markdown" },
  bundle: { glyph: "▤", cls: "text-sol-orange bg-sol-orange/10", label: "bundle" },
};

function GateBadges({ a }: { a: ArtifactRow }) {
  const badges: Array<{ icon: React.ReactNode; title: string }> = [];
  if (a.card_only) badges.push({ icon: <Lock className="w-3 h-3" />, title: "Only people who can read its decision" });
  if (a.has_password) badges.push({ icon: <Lock className="w-3 h-3" />, title: "Password protected" });
  if (a.email_gate) badges.push({ icon: <Mail className="w-3 h-3" />, title: "Email gate" });
  if (a.expires_at)
    badges.push({
      icon: <Timer className="w-3 h-3" />,
      title:
        a.expires_at < Date.now()
          ? "Expired"
          : `Expires ${new Date(a.expires_at).toLocaleString()}`,
    });
  if (badges.length === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 text-sol-yellow">
      {badges.map((b, i) => (
        <span key={i} title={b.title} className="inline-flex">
          {b.icon}
        </span>
      ))}
    </span>
  );
}

function Author({ a }: { a: ArtifactRow }) {
  if (!a.author) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-meta text-sol-text-muted min-w-0">
      {a.author.image ? (
        <AvatarImg src={a.author.image} alt="" className="w-3.5 h-3.5 rounded-full flex-shrink-0" />
      ) : (
        <User className="w-3.5 h-3.5 p-px rounded-full bg-sol-bg-highlight text-sol-text-dim flex-shrink-0" />
      )}
      <span className="truncate">{a.author.name ?? "teammate"}</span>
    </span>
  );
}

/** The publishing session, sized like the meta around it and cut by the
 *  space it has, with an ellipsis. */
function SessionRef({ a }: { a: ArtifactRow }) {
  if (!a.session_short_id) return null;
  return (
    <span className="flex min-w-0 text-meta">
      <EntityIdPill shortId={a.session_short_id} type="session" wide />
    </span>
  );
}

function Stats({ a }: { a: ArtifactRow }) {
  return (
    <>
      <span className="inline-flex items-center gap-1" title={`${a.views} views`}>
        <Eye className="w-3 h-3" /> {a.views}
      </span>
      {a.comments_open > 0 && (
        <span
          className="inline-flex items-center gap-1 text-sol-orange"
          title={`${a.comments_open} open comment${a.comments_open === 1 ? "" : "s"}`}
        >
          <MessageSquare className="w-3 h-3" /> {a.comments_open}
        </span>
      )}
      <GateBadges a={a} />
    </>
  );
}

/** `card` is the gallery tile; `row` is one line of the timeline, with the
 *  same menu, stats and provenance. */
export function ArtifactCard({
  artifact: a,
  onTeamEdit,
  layout = "card",
  time,
}: {
  artifact: ArtifactRow;
  onTeamEdit?: (a: ArtifactRow) => void;
  layout?: "card" | "row";
  /** The moment a row is placed at on the timeline. Default: last update. */
  time?: number;
}) {
  const deleteArtifact = useMutation(api.artifacts.deleteForWeb);
  const kind = KIND_GLYPH[a.kind] ?? KIND_GLYPH.html;
  // The serve route refuses gated artifacts' capture and content alike (no
  // visual leak), so a gated card shows its kind glyph.
  const gated = !!a.has_password || !!a.email_gate || !!a.card_only;
  const age = relativeTime(a.updated_at);
  const expired = !!a.expires_at && a.expires_at < Date.now();
  // Opening goes through the sign-in relay so the page knows its reader;
  // copying hands out the plain address.
  const openHref = pageOpenUrl(a.slug, a.url);

  const copyLink = async () => {
    try {
      await copyToClipboard(a.url);
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy link");
    }
  };

  // A page of a team whose data is regulated is deleted for good, through the
  // shared review, by its owner or a team admin; any other page by its owner.
  const teams = useInboxStore((s) => s.teams);
  const team = regulatedTeam(teams, a.team_gate);
  const canDelete = !!a.manage_url || !!team?.admin;
  const [reviewing, setReviewing] = useState(false);
  const runDelete = async () => {
    const r = await deleteArtifact({ slug: a.slug });
    if (r && "error" in r && r.error) toast.error(r.error);
    else toast.success("Page deleted");
  };
  const deleteWithConfirm = async () => {
    if (team) return setReviewing(true);
    if (!window.confirm(`Delete "${a.title}" and its whole version history? The link stops working immediately.`)) return;
    await runDelete();
  };

  const ctxMenu = useContextMenu();
  const installApp = useInstallAsApp(a.slug);
  const review = reviewing && team ? (
    <SwitchReview
      ledger={permanentDeleteLedger({
        what: "page",
        title: a.title || a.slug,
        team: team.name,
        figures: [{ value: String(a.version), label: a.version === 1 ? "version" : "versions", tone: "warn" }, { value: String(a.views), label: "views" }],
        reaches: PAGE_REACHES,
      })}
      onClose={() => setReviewing(false)}
      onConfirm={() => { setReviewing(false); void runDelete(); }}
    />
  ) : null;

  // ONE item list serves both the hover kebab and the right-click cursor menu,
  // so the two surfaces can never drift.
  const menuItems = (
    <>
      <CtxItem icon={ExternalLink} onSelect={() => window.open(openHref, "_blank", "noopener")}>
        Open
      </CtxItem>
      <CtxItem icon={Copy} onSelect={copyLink}>Copy link</CtxItem>
      <ForwardCtxItem url={a.url} label="page" />
      <InstallAsAppItem act={installApp} />
      {a.manage_url && (
        <>
          <CtxSeparator />
          {/* Manage opens the artifact's own owner sheet (#o= key stays in
              the fragment); rollback, gates, viewers and stats all live
              there. */}
          <CtxItem icon={Settings2} onSelect={() => window.open(a.manage_url!, "_blank", "noopener")}>
            Manage
          </CtxItem>
          <CtxItem
            icon={Pencil}
            onSelect={() => window.open(a.edit_url ?? withEditParam(a.manage_url!), "_blank", "noopener")}
          >
            Edit
          </CtxItem>
        </>
      )}
      {canDelete && (
        <>
          <CtxSeparator />
          <CtxItem danger icon={Trash2} onSelect={deleteWithConfirm}>
            Delete
          </CtxItem>
        </>
      )}
      {a.can_team_edit && onTeamEdit && (
        <>
          <CtxSeparator />
          {/* Teammate editing goes through authed convex actions — no
              owner keys ever reach a teammate. */}
          <CtxItem icon={Pencil} onSelect={() => onTeamEdit(a)}>Edit (team)</CtxItem>
        </>
      )}
    </>
  );

  const thumb = (
    <PageThumb
      slug={a.slug}
      version={a.version}
      hasThumb={a.has_thumb}
      gated={gated}
      title={a.title}
      fallback={
        <div className={`w-full h-full flex items-center justify-center ${kind.cls}`}>
          <span className={`font-mono opacity-70 select-none ${layout === "row" ? "text-sm" : "text-3xl"}`}>{kind.glyph}</span>
        </div>
      }
    />
  );

  const kebab = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className="p-1.5 rounded bg-sol-bg/90 border border-sol-border/60 text-sol-text-muted hover:text-sol-text shadow-sm"
          aria-label="Page actions"
        >
          <MoreHorizontal className="w-4 h-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[190px]">
        {menuItems}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // Cursor-anchored twin of the kebab — same items, same handlers.
  const cursorMenu = (
    <ContextMenu state={ctxMenu}>
      {() => (
        <>
          <CtxHeader title={a.title || a.slug} />
          {menuItems}
        </>
      )}
    </ContextMenu>
  );

  if (layout === "row") {
    const at = new Date(time ?? a.updated_at);
    return (
      <div
        className="group relative flex items-center gap-3 px-2 py-1.5 rounded-md hover:bg-sol-bg-alt/70 transition-colors"
        onContextMenu={(e) => ctxMenu.open(e, undefined)}
      >
        <span className="w-[70px] flex-shrink-0 whitespace-nowrap text-meta font-mono tabular-nums text-sol-text-dim" title={at.toLocaleString()}>
          {at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
        </span>
        <a
          href={openHref}
          target="_blank"
          rel="noreferrer"
          className={`block w-16 aspect-[1.91/1] flex-shrink-0 rounded overflow-hidden border border-sol-border/30 ${expired ? "opacity-50" : ""}`}
          title={`Open ${a.url}`}
        >
          {thumb}
        </a>
        <a
          href={openHref}
          target="_blank"
          rel="noreferrer"
          className="flex-1 min-w-0 text-sm text-sol-text truncate hover:text-sol-cyan transition-colors"
          title={a.title}
        >
          {a.title || a.slug}
        </a>
        <span className="hidden md:inline-flex items-center gap-2 text-meta font-mono text-sol-text-dim flex-shrink-0">
          <span>v{a.version}</span>
          <span>{kind.label}</span>
          {expired && <span className="text-sol-red">expired</span>}
        </span>
        <span className="hidden sm:inline-flex items-center gap-3 text-meta text-sol-text-dim w-[88px] flex-shrink-0">
          <Stats a={a} />
        </span>
        <span className="hidden lg:flex w-36 flex-shrink-0 min-w-0"><Author a={a} /></span>
        <span className="hidden lg:flex w-44 flex-shrink-0 min-w-0">
          <SessionRef a={a} />
        </span>
        <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity flex-shrink-0">{kebab}</div>
        {cursorMenu}
        {review}
        <InstallHandoff slug={a.slug} title={a.title} act={installApp} />
      </div>
    );
  }

  return (
    <div
      className="group relative flex flex-col rounded-lg border border-sol-border/40 bg-sol-bg-alt/40 overflow-hidden transition-colors hover:border-sol-border hover:bg-sol-bg-alt/70"
      onContextMenu={(e) => ctxMenu.open(e, undefined)}
    >
      {/* Thumbnail / kind glyph */}
      <a
        href={openHref}
        target="_blank"
        rel="noreferrer"
        className={`block aspect-[1.91/1] w-full overflow-hidden border-b border-sol-border/30 ${expired ? "opacity-50" : ""}`}
        title={`Open ${a.url}`}
      >
        {thumb}
      </a>

      {/* Hover actions */}
      <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
        {kebab}
      </div>

      {cursorMenu}
      {review}
      <InstallHandoff slug={a.slug} title={a.title} act={installApp} />

      {/* Body */}
      <div className="flex flex-col gap-1.5 p-3">
        <a
          href={openHref}
          target="_blank"
          rel="noreferrer"
          className="text-sm font-medium text-sol-text truncate hover:text-sol-cyan transition-colors"
          title={a.title}
        >
          {a.title || a.slug}
        </a>

        <div className="flex items-center gap-2 text-meta text-sol-text-muted font-mono">
          <span className="px-1 py-px rounded bg-sol-bg-highlight border border-sol-border/40 text-sol-text-muted">
            v{a.version}
          </span>
          <span>{kind.label}</span>
          {age && (
            <>
              <span className="text-sol-text-dim">&middot;</span>
              <span title={new Date(a.updated_at).toLocaleString()}>{age}</span>
            </>
          )}
          {expired && <span className="text-sol-red">expired</span>}
        </div>

        <div className="flex items-center gap-3 text-meta text-sol-text-dim">
          <Stats a={a} />
        </div>

        {(a.session_short_id || a.author) && (
          <div className="flex items-center gap-2 min-w-0 max-w-full overflow-hidden whitespace-nowrap">
            <Author a={a} />
            <SessionRef a={a} />
          </div>
        )}
      </div>
    </div>
  );
}
