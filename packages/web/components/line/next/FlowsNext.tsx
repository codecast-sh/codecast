"use client";
// Design prototype (ct-111979): the Flows page redrawn around five jobs: follow one
// item to Live, read the map of paths and where work piles up, watch batches and
// queues, judge capacity and yield, and read how flows are put together. Draws a
// PathModel (lib/line/pathModel.ts). Throwaway: lives on the flows-design branch.
import { useCallback, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Search } from "lucide-react";
import { ShareControl } from "../../ShareControl";
import type { PathModel } from "../../../lib/line/pathModel";
import { MapKey, PathMap } from "./PathMap";
import { NodeDrawer } from "./NodeDrawer";
import { ChangesList } from "./ChangesList";
import { CapacityView } from "./CapacityView";
import { LibraryView } from "./LibraryView";
import { TracePage } from "./TracePage";
import { allItems, figures } from "./pathView";
import "../workspace/workspace.css";
import "../pipeline/pipeline.css";
import "./flowsNext.css";

export type Tab = "map" | "changes" | "capacity" | "library";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "map", label: "Map" },
  { id: "changes", label: "Changes" },
  { id: "capacity", label: "Capacity" },
  { id: "library", label: "Library" },
];

export function FlowsNext({ model }: { model: PathModel }) {
  const search = useSearchParams();
  const router = useRouter();
  const tab = (search?.get("tab") as Tab) || "map";
  const node = search?.get("node") ?? null;
  const item = search?.get("item") ?? null;
  const go = useCallback((patch: Record<string, string | null>) => {
    const p = new URLSearchParams(search?.toString() ?? "");
    for (const [k, v] of Object.entries(patch)) { if (v == null) p.delete(k); else p.set(k, v); }
    router.push(`/flowsnext${p.toString() ? `?${p}` : ""}`);
  }, [router, search]);
  const figs = useMemo(() => figures(model), [model]);

  let body: ReactNode;
  if (item) body = <TracePage model={model} id={item} onNode={(id) => go({ item: null, tab: "map", node: id })} />;
  else if (tab === "changes") body = <ChangesList model={model} onItem={(id) => go({ item: id })} />;
  else if (tab === "capacity") body = <CapacityView model={model} onItem={(id) => go({ item: id })} />;
  else if (tab === "library") body = <LibraryView model={model} />;
  else body = (
    <>
      <div className="pv-stats fx-figs">
        {figs.map((f) => (
          <button key={f.key} type="button" className="pv-stat" data-tone={f.tone} onClick={() => go(f.open)}>
            <span className="pv-stat-v">{f.value}{f.small ? <small>{f.small}</small> : null}</span>
            <span className="pv-stat-l">{f.label}</span>
          </button>
        ))}
      </div>
      <PathMap model={model} picked={node} onPick={(id) => go({ node: id })} />
      <MapKey />
    </>
  );

  return (
    <div className="lw fx" data-flows-next>
      <div className="pv fx-page">
        <header className="pv-head fx-head">
          <div className="pv-head-text">
            <span className="pv-crumb">{model.team}</span>
            <h2 className="pv-title">Flows</h2>
          </div>
          <span className="pv-head-actions">
            <FindBox model={model} onItem={(id) => go({ item: id, node: null })} />
            {item ? null : <ShareControl label="flows" path="/flows" />}
          </span>
        </header>
        <nav className="fx-tabs" aria-label="Flows">
          {TABS.map((t) => (
            <Link key={t.id} href={`/flowsnext?tab=${t.id}`} className="fx-tab" aria-current={!item && tab === t.id ? "page" : undefined}>{t.label}</Link>
          ))}
        </nav>
        {body}
      </div>
      {node && !item ? <NodeDrawer model={model} id={node} onClose={() => go({ node: null })} onItem={(id) => go({ item: id, node: null })} /> : null}
    </div>
  );
}

/** Type an id or words from a title; Enter opens the first match. */
function FindBox({ model, onItem }: { model: PathModel; onItem: (id: string) => void }) {
  const [q, setQ] = useState("");
  const items = useMemo(() => allItems(model), [model]);
  const hits = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (s.length < 2) return [];
    return items.filter((i) => i.item.id.toLowerCase().includes(s) || i.item.title.toLowerCase().includes(s)).slice(0, 6);
  }, [items, q]);
  return (
    <div className="fx-find">
      <Search aria-hidden className="fx-find-icon" />
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && hits[0]) { onItem(hits[0].item.id); setQ(""); } }}
        placeholder="Find a request, fix or change"
        aria-label="Find a request, fix or change"
      />
      {hits.length ? (
        <ul className="fx-find-hits" role="listbox">
          {hits.map((h) => (
            <li key={h.item.id}>
              <button type="button" onClick={() => { onItem(h.item.id); setQ(""); }}>
                <span className="fx-id">{h.item.id}</span>
                <span className="fx-find-title">{h.item.title}</span>
                <span className="fx-find-where">{h.where}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
