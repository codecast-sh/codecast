// Stopping a folder's sync when it has sessions on the server: keep them or delete them for good. A folder a team can
// open stops being shared either way, so the changes the team keeps are listed here too.
import { AlertTriangle } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { RepositoryChangesStay } from "./ChangesStay";

export type PendingUnsync = {
  path: string;
  /** Every checkout the action applies to; `path` names the row. */
  paths: string[];
  sessionCount: number;
  /** The team whose share ends with the sync, and the repository it was of. */
  stay: { teamId: string; repository: string } | null;
};

export function UnsyncDialog({ pending, busy, onUnsync, onClose }: { pending: PendingUnsync | null; busy: boolean; onUnsync: (deleteConversations: boolean) => void; onClose: () => void }) {
  return (
    <Dialog open={!!pending} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="bg-sol-bg border-sol-border sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sol-text">
            <AlertTriangle className="h-5 w-5 text-sol-yellow" />
            Remove sync for {pending ? pending.path.split("/").at(-1) || pending.path : ""}?
          </DialogTitle>
          <DialogDescription className="text-sol-text-muted">
            This has {pending?.sessionCount} synced conversation{pending?.sessionCount !== 1 ? "s" : ""}.
            You can keep them on the server or delete them permanently.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 py-2">
          <div className="break-all rounded-md bg-sol-bg-alt px-3 py-2 font-mono text-xs text-sol-text-muted">{pending?.path}</div>
          {pending?.stay ? <RepositoryChangesStay {...pending.stay} /> : null}
        </div>
        <DialogFooter className="min-w-0 flex-wrap gap-2 sm:space-x-0">
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="outline" onClick={() => onUnsync(false)} className="border-sol-cyan text-sol-cyan hover:bg-sol-cyan/10" disabled={busy}>
            {busy ? "Removing..." : "Keep conversations"}
          </Button>
          <Button variant="red" onClick={() => onUnsync(true)} disabled={busy}>
            {busy ? "Deleting..." : "Delete conversations"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
