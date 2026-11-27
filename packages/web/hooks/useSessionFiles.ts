// The files the session linked to a vault's editor touched (sessionFiles), for
// the Files page's Session tab and the top of quick open. Reads the session's
// transcript as this window already holds it: the conversation beside the
// editor is loaded, and one never opened here lists nothing until it is.

import { useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useVaultStore } from "../store/vaultStore";
import { useAgentStore } from "../lib/code/agent/agentStore";
import { vaultRootOf } from "../lib/code/agent/live";
import { sessionFiles, type SessionFile } from "../lib/code/agent/sessionFiles";

const NONE: SessionFile[] = [];

export function useSessionFiles(vaultId: string | null | undefined): { sessionId: string | null; files: SessionFile[] } {
  const sessionId = useAgentStore((s) => (vaultId ? (s.links[vaultId]?.sessionId ?? null) : null));
  const messages = useInboxStore((s) => (sessionId ? s.messages[sessionId] : undefined));
  const cwd = useInboxStore((s) => (sessionId ? (s.sessions[sessionId]?.project_path ?? s.sessions[sessionId]?.git_root ?? null) : null));
  // The file table moves on every watcher event; a scan is when it fills.
  const scannedAt = useVaultStore((s) => s.scannedAt);
  const files = useMemo(() => {
    const root = vaultId ? vaultRootOf(vaultId) : null;
    if (!root || !messages?.length) return NONE;
    const table = useVaultStore.getState().files;
    return sessionFiles({ messages, cwd, root, isFile: (p) => !!table[p] && !table[p].dir });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultId, messages, cwd, scannedAt]);
  return { sessionId, files };
}
