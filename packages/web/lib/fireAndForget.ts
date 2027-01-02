// Fire and forget (docs/architecture/fire-and-forget.md): the start the
// composer's Ship it makes: the composer's own create (convex dispatch
// createSession) with the flag and the request as its first turn.
import { toast } from "sonner";
import { createOptionsFromStub, isConvexId, useInboxStore } from "../store/inboxStore";
import { startedTemporary } from "../store/temporarySlice";
import { newSessionAgentHold } from "./newSessionAgentHold";
import { awaitUpload } from "./pendingUploads";
import { composeLinkHref } from "./composeLink";
import { isPaletteWindow } from "./windowRole";

export type FireAndForgetImage = { storageId?: string; previewUrl: string; mime: string; uploading: boolean };

const gist = (text: string) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
};

/** Start the stub's request fire and forget, as a fresh session with every pick the stub's pickers hold
 *  (createOptionsFromStub): the same create the composer's send makes, plus the flag and the first turn. The stub
 *  itself stays as it is, like a send to a role. A refused start reopens a composer on the same words. Resolves the
 *  new session's id, or null when it did not start. */
export async function startFireAndForgetFrom(stubId: string, text: string, images: FireAndForgetImage[] = []): Promise<string | null> {
  const store = useInboxStore.getState();
  const row = store.sessions[stubId] as Record<string, any> | undefined;
  const reopen = () => {
    // The desktop's popup window has hidden by now and draws no other composer:
    // the main window opens one on the same words (a compose link).
    if (isPaletteWindow()) return window.__CODECAST_ELECTRON__?.paletteNavigate?.(composeLinkHref(text, { project: row?.project_path || undefined, agent: row?.agent_type || undefined }));
    useInboxStore.getState().openCompose(text, { projectPath: row?.project_path || undefined, gitRoot: row?.git_root || undefined, agentType: row?.agent_type, ...(row?.target_device_id ? { deviceId: row.target_device_id } : {}) });
  };
  try {
    const held = newSessionAgentHold(store, stubId);
    if (held) throw new Error(held);
    const ids = (await Promise.all(images.map((img) => img.storageId ?? awaitUpload(img.previewUrl)))).filter((x): x is string => !!x);
    const opts = createOptionsFromStub(store, stubId, { firstMessage: { content: text, clientId: "" } });
    const sessionId = freshSessionId();
    // The composer's Temporary switch counts here too: the create is private (createOptionsFromStub) and the new session is marked once it has an id.
    const created = startedTemporary(store, row, sessionId, store.createSession({
      ...opts,
      session_id: sessionId,
      fire_and_forget: true,
      first_message: text,
      ...(ids.length ? { first_message_images: ids } : {}),
    }));
    // In recents at once, under the place on screen: the way back for a follow-up.
    useInboxStore.getState().recordRecentVisit({ kind: "session", key: sessionId }, { belowCurrent: true });
    const conversationId = await created;
    // Out of the inbox feed, so no altKey sync rekeys it: move its row and its
    // recents entry onto the server id here.
    if (isConvexId(String(conversationId ?? ""))) useInboxStore.getState().resolveSessionId(sessionId, String(conversationId));
    // A new project it started is its own; the blank left behind starts none.
    if (opts.new_project) useInboxStore.getState().setSessionNewProject(stubId, false);
    toast.success(`Shipping: ${gist(text) || "your change"}`, {
      description: "It comes back only if it needs you.",
      action: conversationId ? { label: "Watch", onClick: () => useInboxStore.getState().navigateToSession(String(conversationId)) } : undefined,
    });
    return conversationId ? String(conversationId) : null;
  } catch (err) {
    toast.error(`Could not start it: ${err instanceof Error ? err.message : String(err)}`);
    reopen();
    return null;
  }
}

const freshSessionId = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
