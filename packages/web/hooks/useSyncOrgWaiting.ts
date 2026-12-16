import { useCallback } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { useFeederError } from "./useSyncCollection";
import { useFeederWorkspace } from "./useWorkspaceArgs";
import { useWorkspaceCollection } from "./useWorkspaceCollection";

const api = _api as any;

export type OrgWaitingRow = {
  _id: string;
  workspace: string;
  waits_on: { via: "owners" | "role" | "nobody"; user_ids: string[]; role_id: string | null };
};

export function applyOrgWaitingPayload(data: any): boolean {
  if (!data || typeof data.workspace !== "string" || !Array.isArray(data.rows)) return false;
  const st = useInboxStore.getState();
  if (Array.isArray(data.sessions) && data.sessions.length > 0) st.syncTable("sessions", data.sessions);
  const workspace: string = data.workspace;
  st.syncTable("orgWaiting", data.rows, { isDelta: true, pruneAbsentScope: (r: OrgWaitingRow) => r.workspace === workspace });
  return true;
}

export const ORG_WAITING_SCOPE = "everyone";

export function orgWaitingFeedOn(scope: string | null | undefined): boolean {
  return scope === ORG_WAITING_SCOPE;
}

export function useSyncOrgWaiting(): void {
  const scope = useInboxStore((s) => s.clientState.ui?.inbox_scope ?? "mine") as string;
  const { args } = useFeederWorkspace();
  const authSettled = useServerAuthSettled();
  const live = orgWaitingFeedOn(scope) && authSettled && args !== "skip";
  const { data, error } = useQueryNoThrow(api.orgWaiting.list, live ? args : "skip");
  useFeederError("orgWaiting:list", error);
  useConvexSync(data, useCallback((payload: any) => { applyOrgWaitingPayload(payload); }, []), { coalesceMs: 300 });
}

const waitsSig = (r: OrgWaitingRow) => `${r.waits_on.via}|${r.waits_on.role_id ?? ""}|${r.waits_on.user_ids.join(",")}`;

export function useOrgWaitingRows(): OrgWaitingRow[] {
  return useWorkspaceCollection<OrgWaitingRow>("orgWaiting", waitsSig);
}
