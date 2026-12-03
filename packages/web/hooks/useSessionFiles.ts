// The files a session touched (sessionFiles), for the Files page's Session tab
// and the top of quick open. The session is the one the person picked for the
// vault, else the conversation the editor was opened from while it shares the
// stage, else the editor's agent link. Listing files needs no right to steer
// the session, so the opener counts even where the agent link passes over it
// (a teammate's conversation, one with no owner row). Reads the session's
// transcript as this window already holds it: the conversation beside the
// editor is loaded, and one never opened here lists nothing until it is.

import { useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useVaultStore } from "../store/vaultStore";
import { useAgentStore } from "../lib/code/agent/agentStore";
import { vaultRootOf } from "../lib/code/agent/live";
import { besideSessionId } from "../lib/code/agent/sessions";
import { sessionFiles, type SessionFile } from "../lib/code/agent/sessionFiles";

const NONE: SessionFile[] = [];

export function useSessionFiles(vaultId: string | null | undefined): { sessionId: string | null; files: SessionFile[] } {
  const override = useAgentStore((s) => (vaultId ? s.overrides[vaultId] : undefined));
  const linked = useAgentStore((s) => (vaultId ? (s.links[vaultId]?.sessionId ?? null) : null));
  const opener = useInboxStore((s) => besideSessionId(s.tabs, s.activeTabId ?? null, s.currentSessionId ?? null));
  const sessionId = override === "none" ? null : override || opener || linked;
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
