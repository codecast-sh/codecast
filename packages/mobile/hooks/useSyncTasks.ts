import { ACTIVE_AGENTS_EVERY_MS, useSyncTasksWithArgs } from "@codecast/web/hooks/useSyncTasks";
import { useWorkspaceArgs } from "./useWorkspaceArgs";

export function useSyncTasks() {
  return useSyncTasksWithArgs(useWorkspaceArgs(), { activeEvery: ACTIVE_AGENTS_EVERY_MS });
}
