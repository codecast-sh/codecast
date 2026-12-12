import { Folder, FolderKanban, Laptop, Lock, Target, Users, type LucideIcon } from "lucide-react";
import { projectAxisNoun } from "../store/workProjects";

/** The icon a Filter row wears for its kind: a team workspace or the personal
 *  one, a Codecast project, a machine, a Top N, else a folder. Labels wear
 *  their colour square instead. */
export function filterKindIcon(key: string): LucideIcon {
  switch (projectAxisNoun(key)) {
    case "workspace": return key.startsWith("ws:user:") ? Lock : Users;
    case "project": return FolderKanban;
    case "machine": return Laptop;
    case "priority": return Target;
    default: return Folder;
  }
}
