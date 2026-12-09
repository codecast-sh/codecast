import { ChevronDown, FolderGit2, Search, X } from "lucide-react";
import { useState } from "react";
import { getLabelColor } from "../../lib/labelColors";
import { SegmentedToggle } from "../SegmentedToggle";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { modernFocusRing } from "../ui/styles";
import { Face } from "./ActivityParts";
import { togglePerson, type ActivityView } from "./activityView";
import type { PersonFacet } from "./activityModel";

// The Activity page's filters, in the header's second row: whose work (Team
// or Mine), the people as faces you press, the project, what waits on
// someone, and at the far right how the days group. Each one is the address
// (useActivityView), so a filtered view can be sent. Classic and Minimal draw
// the buttons 28px tall, level with the faces and the toggles beside them
// (Button's Classic sm is 32px); Modern's controls are its `modern:` ones.

/** The filter row's buttons: 28px in Classic and Minimal, Modern's sm there. */
const ROW_BUTTON = "h-7 modern:h-control-sm";

const FACES_SHOWN = 8;

const SCOPES = [
  { key: "team", label: "Team" },
  { key: "my", label: "Mine" },
];
const GROUPINGS = [
  { key: "person", label: "People" },
  { key: "project", label: "Projects" },
];

export function ActivityScopeToggle({ view, set }: { view: ActivityView; set: (patch: Partial<ActivityView>) => void }) {
  return <SegmentedToggle size="sm" value={view.scope} onChange={(k) => set({ scope: k as ActivityView["scope"], people: [] })} items={SCOPES} />;
}

export function ActivityFilterRow({ view, set, hasTeam, faces, projects, needsCount }: {
  view: ActivityView;
  set: (patch: Partial<ActivityView>) => void;
  hasTeam: boolean;
  faces: PersonFacet[];
  projects: Array<{ name: string; sessions: number }>;
  needsCount: number;
}) {
  const filtered = view.people.length > 0 || !!view.project || view.needs || !!view.dir;
  return (
    <div data-activity-filters className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      {hasTeam && <ActivityScopeToggle view={view} set={set} />}
      {view.scope === "team" && faces.length > 1 && (
        <PeopleFaces faces={faces} selected={view.people} onToggle={(id) => set({ people: togglePerson(view.people, id) })} />
      )}
      {projects.length > 0 && <ProjectMenu projects={projects} value={view.project} onChange={(project) => set({ project })} />}
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-pressed={view.needs}
        data-activity-needs-toggle
        onClick={() => set({ needs: !view.needs })}
        className={`${ROW_BUTTON} ${view.needs ? "border-sol-yellow/50 bg-sol-yellow/10 text-sol-text modern:border-sol-yellow/50 modern:bg-sol-yellow/10 modern:text-sol-text" : "text-sol-text-muted modern:text-sol-text-muted"}`}
      >
        <SessionStatusMark status="needs_you" labeled />
        Needs someone
        <span className={`tabular-nums ${needsCount > 0 ? "text-sol-yellow" : "text-sol-text-dim"}`}>{needsCount}</span>
      </Button>
      {view.dir && (
        <Button type="button" variant="ghost" size="sm" className={ROW_BUTTON} onClick={() => set({ dir: null })} title={view.dir} aria-label={`Show every workspace, not only ${view.dir}`}>
          <FolderGit2 aria-hidden />
          <span className="font-mono">{view.dir.split("/").filter(Boolean).pop()}</span>
          <X aria-hidden />
        </Button>
      )}
      {filtered && (
        <Button type="button" variant="ghost" size="sm" className={`${ROW_BUTTON} text-sol-text-muted modern:text-sol-text-muted`} onClick={() => set({ people: [], project: null, needs: false, dir: null })}>
          Clear
        </Button>
      )}
      <span className="ml-auto">
        <SegmentedToggle variant="bare" size="sm" value={view.group} onChange={(k) => set({ group: k as ActivityView["group"] })} items={GROUPINGS} />
      </span>
    </div>
  );
}

/** Everyone in the feed as a face: press one to see only theirs, more to add
 *  them. Working now wears a green dot; the rest of the team folds into +N. */
function PeopleFaces({ faces, selected, onToggle }: { faces: PersonFacet[]; selected: string[]; onToggle: (id: string) => void }) {
  // A chosen face never folds away, wherever it ranks.
  const chosen = faces.filter((f) => selected.includes(f.actor.id));
  const rest = faces.filter((f) => !selected.includes(f.actor.id));
  const room = Math.max(0, FACES_SHOWN - chosen.length);
  const shown = [...chosen, ...rest.slice(0, room)].sort((a, b) => faces.indexOf(a) - faces.indexOf(b));
  const hidden = rest.slice(room);
  const any = selected.length > 0;
  return (
    <div role="group" aria-label="People" className="flex items-center gap-0.5">
      {shown.map((f) => {
        const on = selected.includes(f.actor.id);
        return (
          <button
            key={f.actor.id}
            type="button"
            aria-pressed={on}
            aria-label={f.actor.name}
            title={`${f.actor.name} · ${f.sessions} session${f.sessions === 1 ? "" : "s"}${f.live ? ` · ${f.live} live` : ""}`}
            data-activity-face={f.actor.id}
            onClick={() => onToggle(f.actor.id)}
            className={`relative flex size-7 items-center justify-center rounded-full transition-opacity modern:duration-press ${modernFocusRing} ${on ? "ring-2 ring-sol-cyan" : any ? "opacity-45 hover:opacity-100" : "hover:opacity-80"}`}
          >
            <Face actor={f.actor} size={24} />
            {f.live > 0 && <LiveDot />}
          </button>
        );
      })}
      {hidden.length > 0 && <MorePeople hidden={hidden} onToggle={onToggle} />}
    </div>
  );
}

/** Working now: the green dot a face wears, in the header and in +N alike. */
function LiveDot() {
  return <span role="img" aria-label="live" className="absolute bottom-0 right-0 size-2 rounded-full bg-sol-green ring-2 ring-sol-bg" />;
}

/** The people past the header, in the header's own order (live first, then by
 *  sessions, the number each row prints), with a search field to jump to one. */
function MorePeople({ hidden, onToggle }: { hidden: PersonFacet[]; onToggle: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const matches = q ? hidden.filter((f) => f.actor.name.toLowerCase().includes(q)) : hidden;
  return (
    <DropdownMenu onOpenChange={(open) => { if (!open) setQuery(""); }}>
      <DropdownMenuTrigger className={`flex h-7 items-center rounded-md px-1.5 text-meta tabular-nums text-sol-text-muted hover:bg-sol-text/[0.06] hover:text-sol-text modern:rounded-control ${modernFocusRing}`}>
        +{hidden.length}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        data-activity-more-people
        className="max-h-80 w-60"
        // Radix focuses the menu itself when it opens (and when the pointer
        // leaves a row): hand that focus to the search field, so typing
        // searches instead of jumping by first letter.
        onFocus={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.querySelector<HTMLInputElement>("[data-activity-people-search]")?.focus();
        }}
      >
        <div className="sticky -top-1 z-10 -mx-1 -mt-1 mb-1 border-b border-sol-border/40 bg-popover px-2 py-1.5">
          <div className="flex h-7 items-center gap-1.5 rounded-md bg-sol-text/[0.04] px-2 focus-within:bg-sol-text/[0.06]">
            <Search aria-hidden className="size-3.5 shrink-0 text-sol-text-dim" />
            <input
              data-activity-people-search
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  e.currentTarget.closest("[data-activity-more-people]")?.querySelector<HTMLElement>("[role=menuitemcheckbox]")?.focus();
                  return;
                }
                if (e.key === "Escape") return; // closes the menu
                // Keep typing out of the menu's typeahead.
                e.stopPropagation();
              }}
              placeholder="Search people"
              aria-label="Search people"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-sol-text outline-none placeholder:text-sol-text-dim"
            />
          </div>
        </div>
        {matches.length === 0 ? (
          <div className="px-2 py-1.5 text-[13px] text-sol-text-dim">No one matches</div>
        ) : (
          matches.map((f) => (
            <DropdownMenuCheckboxItem
              key={f.actor.id}
              checked={false}
              onCheckedChange={() => onToggle(f.actor.id)}
              title={`${f.actor.name} · ${f.sessions} session${f.sessions === 1 ? "" : "s"}${f.live ? ` · ${f.live} live` : ""}`}
              className="gap-2"
            >
              <span className="relative flex shrink-0">
                <Face actor={f.actor} size={18} />
                {f.live > 0 && <LiveDot />}
              </span>
              <span className="min-w-0 flex-1 truncate">{f.actor.name}</span>
              <span className="text-meta tabular-nums text-sol-text-dim">{f.sessions}</span>
            </DropdownMenuCheckboxItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProjectMenu({ projects, value, onChange }: { projects: Array<{ name: string; sessions: number }>; value: string | null; onChange: (project: string | null) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" data-activity-project-menu className={`${ROW_BUTTON} ${value ? "" : "text-sol-text-muted modern:text-sol-text-muted"}`}>
          {value ? <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${getLabelColor(value).dot}`} /> : <FolderGit2 aria-hidden />}
          <span className={value ? "max-w-[12rem] truncate font-mono" : ""}>{value ?? "All projects"}</span>
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80">
        <DropdownMenuItem onSelect={() => onChange(null)}>All projects</DropdownMenuItem>
        <DropdownMenuSeparator />
        {projects.map((p) => (
          <DropdownMenuItem key={p.name} onSelect={() => onChange(p.name === value ? null : p.name)} className="gap-2">
            <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${getLabelColor(p.name).dot}`} />
            <span className={`min-w-0 flex-1 truncate font-mono ${p.name === value ? "text-sol-cyan" : ""}`}>{p.name}</span>
            <span className="text-meta tabular-nums text-sol-text-dim">{p.sessions}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
