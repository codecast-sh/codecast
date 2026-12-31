// One object a search found (a to-do, plan, note, routine, project, goal,
// role, person or published page), drawn with the marks and facts its card
// draws wherever it is shared (EntityObjectCard: EntityKindIcon, CardMetaLine),
// so a task reads the same in a search, a message and its board.
import { memo } from "react";
import Link from "next/link";
import { Globe } from "lucide-react";
import { EntityKindIcon, CardMetaLine } from "../EntityObjectCard";
import { AuthorAvatar } from "../entityDisplay";
import { RoleFace } from "../org/RoleFace";
import { ShortId } from "../ShortId";
import { FoundChangeState } from "../changes/PaletteChanges";
import { changeMatchedBy } from "../../hooks/useChangeSearch";
import { formatSearchTimestamp } from "../../lib/searchTimestamp";
import { highlightMatch, getSnippet } from "../../lib/searchHighlight";
import { parseQueryTerms, snippetAround, termSpans } from "@codecast/shared/search";
import { memberAvatarUrl } from "../../lib/liveEntities";
import { pageOpenUrl } from "../../lib/publishedPageUrls";
import type { ObjectHit as Hit } from "../../hooks/useObjectSearch";

/** A long title shows the stretch around its hit, so the words found are never
 *  past the row's ellipsis. */
const TITLE_WINDOW = 72;

/** The kinds whose card carries a facts line worth a row's second line. */
const WITH_META = new Set(["task", "plan", "doc", "trigger"]);

function Mark({ hit }: { hit: Hit }) {
  if (hit.kind === "person") return <AuthorAvatar name={hit.title} avatar={memberAvatarUrl(hit.entity)} size={16} />;
  if (hit.kind === "role") return <RoleFace role={hit.entity} size={16} />;
  if (!hit.type) return <Globe className="h-3.5 w-3.5 text-sol-cyan" />;
  return <EntityKindIcon type={hit.type} entity={hit.entity} />;
}

export const ObjectHit = memo(function ObjectHit({ hit, highlight, selected = false, onHover }: {
  hit: Hit;
  highlight: string;
  selected?: boolean;
  onHover?: () => void;
}) {
  const shortId = hit.entity?.short_id;
  const handle = hit.kind === "role" && hit.entity?.handle ? `@${hit.entity.handle}` : null;
  // Found by what it is for, not what it is called (a plan's goal, a
  // routine's instruction, a change's branch): the stretch that matched follows the title.
  const terms = parseQueryTerms(highlight);
  const body: string | undefined = termSpans(hit.title, terms).length === 0 ? hit.entity?.goal || hit.entity?.prompt : undefined;
  const why = body && termSpans(body, terms).length > 0 ? snippetAround(body.replace(/\s+/g, " "), terms, 90) : hit.kind === "change" ? changeMatchedBy(hit.entity, highlight) : undefined;
  const done = hit.kind === "task" && (hit.entity?.status === "done" || hit.entity?.status === "dropped");
  return (
    <Link
      // A page hit's key is its slug; the page opens through the sign-in relay.
      href={hit.kind === "page" ? pageOpenUrl(hit.key, hit.href) : hit.href}
      target={hit.external ? "_blank" : undefined}
      onMouseEnter={onHover}
      data-search-object={hit.kind}
      data-selected={selected || undefined}
      className={`flex h-9 min-w-0 items-center gap-2.5 rounded-lg border px-3 no-underline transition-colors ${
        selected ? "border-sol-border bg-sol-bg-alt shadow-sm" : "border-transparent hover:border-sol-border/60 hover:bg-sol-bg-alt/60"
      }`}
    >
      <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center"><Mark hit={hit} /></span>
      <span className={`min-w-0 truncate text-[14px] ${done ? "text-sol-text-muted" : "text-sol-text"}`}>{highlightMatch(hit.title.length > TITLE_WINDOW ? getSnippet(hit.title, highlight, TITLE_WINDOW) : hit.title, highlight)}</span>
      {why && <span className="min-w-0 flex-shrink-[3] truncate text-[12px] text-sol-text-dim">{highlightMatch(why, highlight)}</span>}
      {handle && <span className="flex-shrink-0 font-mono text-meta text-sol-text-dim">{highlightMatch(handle, highlight)}</span>}
      <span className="flex-1" />
      {/* The card's facts line, kept to the row: what state it is in. */}
      {hit.type && WITH_META.has(hit.kind) && hit.entity && (
        <span className="max-w-[40%] flex-shrink-0 overflow-hidden [&>div]:mt-0 [&>div]:flex-nowrap">
          {/* A doc's dates repeat the row's own time column. */}
          <CardMetaLine type={hit.type} entity={hit.kind === "doc" ? { ...hit.entity, created_at: undefined } : hit.entity} />
        </span>
      )}
      {hit.kind === "change" && <FoundChangeState id={hit.key} />}
      <ShortId id={shortId} className="text-meta text-sol-text-dim" />
      {hit.at ? <span className="flex-shrink-0 whitespace-nowrap text-meta tabular-nums text-sol-text-dim">{formatSearchTimestamp(hit.at)}</span> : null}
    </Link>
  );
});
