// What only a person does to a shared MCP server, in the app (convex/mcpServers.ts):
// set or replace its key, and remove it. An api token, what an agent holds,
// does neither once a key is held, so the CLI points here. The key is typed
// into a field that keeps it in this component's state only: it never goes
// through the store (which persists to the browser) or into a row, and it is
// cleared when the dialog closes.
import { useState } from "react";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { mcpRemoveLedger } from "../consequential/mcpToolLedger";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { useT } from "../../hooks/useI18n";

/** Each answers with the server's refusal as a sentence, or null when it worked. */
export type ManageServer = {
  saveKey: (server: any, key: string) => Promise<string | null>;
  remove: (server: any) => Promise<string | null>;
};

/** `toolsKnown` is false until the tools feed has arrived: the count the review shows is not known yet, so the remove waits. */
export function McpServerManage({ server, toolsOn, toolsKnown, manage }: { server: any; toolsOn: number; toolsKnown: boolean; manage: ManageServer }) {
  const t = useT();
  const [dialog, setDialog] = useState<"key" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => setDialog(null);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3" data-mcp-manage>
      <button type="button" className="text-xs text-sol-text-muted hover:text-sol-text" aria-haspopup="dialog" onClick={() => { setError(null); setDialog("key"); }} data-mcp-key-open>
        {server.has_key ? t("Replace key") : t("Set key")}
      </button>
      <button type="button" className="text-xs text-sol-text-muted hover:text-sol-red" aria-haspopup="dialog" onClick={() => { setError(null); setDialog("remove"); }} data-mcp-remove-open>
        {t("Remove server")}
      </button>
      {error && <span className="text-xs text-sol-red" data-mcp-manage-error>{error}</span>}
      {dialog === "key" && <KeyDialog name={server.name} onClose={close} onSave={async (key) => { const err = await manage.saveKey(server, key); if (err) setError(err); else close(); return err; }} />}
      {dialog === "remove" && (
        <SwitchReview
          ledger={mcpRemoveLedger({ name: server.name, host: server.host, hasKey: !!server.has_key, toolsOn, blocked: toolsKnown ? undefined : t("Loading") })}
          onClose={close}
          onConfirm={async () => { const err = await manage.remove(server); if (err) setError(err); close(); }}
        />
      )}
    </div>
  );
}

function KeyDialog({ name, onClose, onSave }: { name: string; onClose: () => void; onSave: (key: string) => Promise<string | null> }) {
  const t = useT();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    const err = await onSave(key.trim());
    setBusy(false);
    if (err) setProblem(err);
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="w-[26rem] max-w-[calc(100vw-1.5rem)] gap-3" data-mcp-key-dialog>
        <DialogTitle className="text-[15px] font-semibold text-sol-text">{t("Key for {name}", { name })}</DialogTitle>
        <DialogDescription className="sr-only">{t("The key stays in the Vault and is used only by the backend")}</DialogDescription>
        <form onSubmit={(e) => { e.preventDefault(); if (key.trim() && !busy) void save(); }} className="flex flex-col gap-3">
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={key}
            onChange={(e) => { setKey(e.target.value); setProblem(null); }}
            className="w-full rounded-md border border-sol-border bg-sol-bg px-3 py-2 font-mono text-sm text-sol-text outline-none focus:border-sol-cyan"
            aria-label={t("Key")}
            data-mcp-key-input
          />
          {problem && <div className="text-xs text-sol-red" role="alert" data-mcp-key-problem>{problem}</div>}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t("Cancel")}</Button>
            <Button type="submit" variant="orange" size="sm" disabled={busy || !key.trim()} data-mcp-key-save>{t("Save key")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
