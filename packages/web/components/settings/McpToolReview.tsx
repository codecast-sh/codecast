// The review a person reads before a shared MCP tool is turned on. It reads the
// tool's whole definition from the server (convex/mcpServers.ts toolDetail): the
// server's description whole, and the input schema in a block that opens on
// demand (a schema's property descriptions are text an agent reads). The read is
// live and not the store's because it is a detail fetched on demand, not a
// registered feed. What ties the approval to what was read is the hash: the
// review pins the first definition it loaded, shows only that, and confirms only
// with its hash. A refresh that lands while the review is open blocks the
// confirm ("Changed while open") and is never approved unseen, and the server
// refuses a hash that no longer matches the stored definition. The text is the
// server's own, so it is data here, never a label.
import { useState } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { mcpToolLedger } from "../consequential/mcpToolLedger";
import { useT } from "../../hooks/useI18n";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";

const api = _api as any;

export type McpToolDetail = {
  name: string;
  host: string;
  description?: string;
  input_schema_json: string;
  read_only_hint?: boolean;
  definition_hash: string;
};

const pretty = (json: string): string => {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
};

export function McpToolReview({ tool, host, wasChanged, onClose, onConfirm }: {
  tool: { _id: string; name: string; read_only_hint?: boolean };
  host: string;
  wasChanged: boolean;
  onClose: () => void;
  onConfirm: (hash: string) => void;
}) {
  const t = useT();
  const { data, error } = useQueryNoThrow(api.mcpServers.toolDetail, { tool_id: tool._id });
  // undefined while it loads, null when the tool is gone or could not be read.
  const live = error ? null : (data as McpToolDetail | null | undefined);
  // The first definition read is the one the person reads, and the only one this review ever confirms.
  const [shown, setShown] = useState<McpToolDetail | null>(null);
  if (live && !shown) setShown(live);
  const moved = !!shown && !!live && live.definition_hash !== shown.definition_hash;
  const blocked = live === null ? t("Not available") : !shown ? t("Loading") : moved ? t("Changed while open") : undefined;
  return (
    <SwitchReview
      ledger={mcpToolLedger({ tool: tool.name, host, readOnlyHint: shown?.read_only_hint ?? tool.read_only_hint, wasChanged, blocked })}
      onClose={onClose}
      onConfirm={() => { if (shown && !blocked) onConfirm(shown.definition_hash); }}
    >
      {shown && <ToolDefinition detail={shown} />}
      {moved && (
        <div className="px-4 pb-3 sm:px-5">
          {/* The way out of "Changed while open": read what it says now. Confirm then sends that hash and no other. */}
          <button type="button" className="text-xs text-sol-cyan hover:underline" onClick={() => setShown(live)} data-mcp-repin>
            {t("Show the new version")}
          </button>
        </div>
      )}
    </SwitchReview>
  );
}

function ToolDefinition({ detail }: { detail: McpToolDetail }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-3 px-4 pb-3 sm:px-5" data-mcp-definition>
      <div data-mcp-description>
        <div className="mb-1 text-xs uppercase tracking-wide text-sol-text-dim">{t("The server describes it")}</div>
        <div className="max-h-48 overflow-y-auto whitespace-pre-wrap text-xs text-sol-text-muted">{detail.description || t("No description")}</div>
      </div>
      <details data-mcp-schema>
        <summary className="cursor-pointer text-xs uppercase tracking-wide text-sol-text-dim">{t("Input schema")}</summary>
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-sol-text-muted">{pretty(detail.input_schema_json)}</pre>
      </details>
    </div>
  );
}
