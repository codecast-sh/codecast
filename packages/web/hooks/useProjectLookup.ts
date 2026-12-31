import { useState } from "react";
import { useAuthToken } from "@convex-dev/auth/react";
import { ConvexHttpClient } from "convex/browser";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { filteredProjectPath, useInboxStore } from "../store/inboxStore";
import { workProjectChipKey } from "../store/workProjects";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

/**
 * Is it known what project `id` is? True once the store holds its row, or the
 * server has answered that this person can read none (deleted, or not theirs).
 * A new session waits on it before it takes a folder from the inbox filter.
 * One read over HTTP, for its definite end: an answer, none, or an error, where
 * a query on the window's socket hangs while that is down (lib/httpQuery, which
 * the phone cannot load: it takes its address from vite). A read that fails
 * answers nothing: the row then comes with useSyncNamedProjects, or the person
 * picks a folder.
 */
export function useProjectLookup(id: string | null): boolean {
  const url = useConvex()?.url;
  const token = useAuthToken();
  const held = useInboxStore((s) => !!id && !!s.projects[id]);
  const [absent, setAbsent] = useState<string | null>(null);
  const known = held || (!!id && absent === id);
  useWatchEffect(() => {
    if (!id || known || !token || !url) return;
    let live = true;
    const client = new ConvexHttpClient(url, { logger: false });
    client.setAuth(token);
    client.query(api.projects.webGetByIds, { ids: [id] }).then((rows: any[]) => {
      if (!live) return;
      if (rows.length) useInboxStore.getState().syncTable("projects", rows, { isDelta: true });
      else setAbsent(id);
    }).catch((e) => console.warn("[project lookup] failed", e));
    return () => { live = false; };
  }, [id, known, token, url]);
  return known;
}

/** A new session opened under a filter to a project the store did not hold has
 *  no folder yet (beginOptimisticSession): give it the project's once that is
 *  known, or the one it would have opened on when there is no such project. */
export function useStubFilterFolder(stubId: string): void {
  const id = useInboxStore((s) => {
    const row = s.sessions[stubId];
    return row?._filterProject?.finding && !row.project_path ? row._filterProject.id : null;
  });
  const known = useProjectLookup(id);
  useWatchEffect(() => {
    if (!id || !known) return;
    const s = useInboxStore.getState();
    s.settleStubFolder(stubId, filteredProjectPath({
      projects: s.projects, sessions: s.sessions, recentProjects: s.recentProjects, machineRoster: s.machineRoster,
      activeProjectFilter: workProjectChipKey(id),
    }));
  }, [stubId, id, known]);
}
