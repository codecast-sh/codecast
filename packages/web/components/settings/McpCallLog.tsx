// The log of calls to one shared MCP server (convex/mcpGateway.ts `calls`), for
// the workspace's admins: when, which tool, who and which session, how it ended,
// how long and how big. It never holds an argument or an answer, so there is
// none to show. A refused call carries the sentence the backend wrote.
//
// Why this is a live query and not a store collection, as the tool review's
// definition is (McpToolReview): the log is a detail an admin opens on demand, so
// there is nothing for the list to paint before it is opened and nothing to keep
// warm. It is read only for admins, one server at a time, newest 50, and it is not
// a fact any other surface renders, so there is no second copy to keep in step.
// Nothing registers a feed for it, and a server's calls never enter the store,
// which persists to the browser. The times follow the clock (useCoarseNow), so
// "5m ago" keeps moving while the panel stays open.
import { useState } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { McpCallRow, McpCallStatus } from "@codecast/shared/contracts/mcpGateway";
import { useT } from "../../hooks/useI18n";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { formatRelative } from "../../lib/utils";

const api = _api as any;

const size = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export function McpCallLog({ server }: { server: { _id: string; name: string } }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2" data-mcp-calls>
      <button type="button" className="text-xs text-sol-text-muted hover:text-sol-text" aria-expanded={open} onClick={() => setOpen(!open)} data-mcp-calls-toggle>
        {open ? t("Hide calls") : t("Calls")}
      </button>
      {open && <Calls serverId={server._id} />}
    </div>
  );
}

function Calls({ serverId }: { serverId: string }) {
  const t = useT();
  const { data, error } = useQueryNoThrow(api.mcpGateway.calls, { server_id: serverId });
  const now = useCoarseNow(30_000);
  const label: Record<McpCallStatus, string> = {
    ok: t("Done"),
    error: t("Failed"),
    denied: t("Refused"),
    limited: t("Held back"),
    started: t("Unfinished"),
  };
  if (error || data === null) return <div className="mt-1 text-xs text-sol-text-dim" data-mcp-calls-state>{t("Not available")}</div>;
  if (data === undefined) return <div className="mt-1 text-xs text-sol-text-dim" data-mcp-calls-state>{t("Loading")}</div>;
  if ("error" in data) return <div className="mt-1 text-xs text-sol-red" data-mcp-calls-state>{data.error}</div>;
  const rows = data.calls as McpCallRow[];
  if (!rows.length) return <div className="mt-1 text-xs text-sol-text-dim" data-mcp-calls-state>{t("No calls yet")}</div>;
  return (
    <ul className="mt-1 divide-y divide-sol-border/40" data-mcp-call-list>
      {rows.map((row) => (
        <li key={row._id} className="py-1.5 text-xs" data-mcp-call={row.status}>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className="w-20 shrink-0 text-sol-text-dim tabular-nums">{formatRelative(row.at, now)}</span>
            <span className={row.status === "ok" ? "w-16 shrink-0 text-sol-green" : row.status === "started" ? "w-16 shrink-0 text-sol-text-dim" : "w-16 shrink-0 text-sol-orange"} data-mcp-call-status>{label[row.status]}</span>
            <span className="font-mono text-sol-text">{row.tool}</span>
            <span className="text-sol-text-muted">{row.person}{row.session ? ` · ${row.session}` : row.no_session ? ` · ${t("no session")}` : ""}</span>
            {(row.status === "ok" || row.status === "error") && <span className="ml-auto tabular-nums text-sol-text-dim">{row.ms} ms · {size(row.bytes)}</span>}
            {row.repeats && row.repeats > 1 ? <span className="tabular-nums text-sol-text-dim">×{row.repeats}</span> : null}
          </div>
          {row.error && <div className="mt-0.5 pl-[8.5rem] text-sol-text-muted" data-mcp-call-error>{row.error}</div>}
        </li>
      ))}
    </ul>
  );
}
