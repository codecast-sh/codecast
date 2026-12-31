// What a change's hover card and card draw, worked out from its record while one is open: where it stands, where it
// leads and who wrote it. A pill draws only the first of these (components/changes/ChangePillState).
import { useMemo } from "react";
import type { Lifecycle } from "@codecast/shared/changeLifecycle";
import { withJourneyLines } from "../lib/changes/journeyLines";
import type { CodeChangeView } from "../lib/changes/record";
import { linksOnce, recordLinks, recordWriters, type RecordWriter } from "../lib/changes/recordLinks";
import { changeReference } from "../lib/changes/reference";
import type { ChangeLinks } from "../lib/changes/rows";
import { useChangeReader } from "./useCodeChanges";
import { useT } from "./useI18n";
import { useOrgRoles } from "./useOrgRoles";

export function useChangeCard(change: CodeChangeView): { lifecycle: Lifecycle | null; whole: boolean; links: ChangeLinks; writers: RecordWriter[] } {
  const reader = useChangeReader();
  const t = useT();
  const { roles } = useOrgRoles();
  return useMemo(() => {
    // `whole`: its own read is in, which is what draws its stages. A record alone says only how it ended.
    const at = changeReference(change, reader);
    const whole = at?.draws === "track";
    const lifecycle = at && withJourneyLines(at.lifecycle, change, t);
    return { lifecycle, whole, links: linksOnce(recordLinks(change, lifecycle, t, roles)), writers: recordWriters(change, t) };
  }, [change, reader, t, roles]);
}
