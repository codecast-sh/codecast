// The phone inbox's lens groupings (Group by anything but None and Status),
// built with the desktop panel's groupers and ordered inside each group by the
// chosen sort (store/inboxArrange arrangeRows), as GlobalSessionPanel and the
// keyboard walk order them. No React Native here, so lib/inboxLensGroups.test.ts
// reads the groups the list draws.
import {
  groupSessionsByMachine, groupSessionsByPlan, groupSessionsForLabelView, groupSessionsForOrgLens, isOrgLensMode,
  type BucketItem, type InboxSession, type InboxViewMode, type PlanItem,
} from '@codecast/web/store/inboxStore';
import type { OrgLensSources } from '@codecast/web/store/orgLens';
import { arrangeRows, type InboxArrange } from '@codecast/web/store/inboxArrange';
import type { NoProjectGrouping } from '@codecast/web/store/clientPrefsTypes';
import type { PriorityStanding } from '@codecast/web/store/priorityOrder';
import { groupSessionsByTrigger, taskDisplayTitle, type TriggerRow } from '@codecast/web/components/triggerTasks';

/** How a group's heading is marked: a label or folder by its name's colour,
 *  "other" muted, a plan, goal or the rest of the lenses by their own tone. */
export type LensTone = 'label' | 'other' | 'plan' | 'goal' | 'lens';
export type LensGroup = { key: string; label: string; items: InboxSession[]; tone: LensTone };

export type LensGroupInputs = {
  mode: InboxViewMode;
  /** The lens pool, filtered: pinned, new, settled and working rows. */
  rows: InboxSession[];
  arrange: Pick<InboxArrange, 'sort' | 'oldestFirst'>;
  placeOf?: (s: InboxSession) => PriorityStanding;
  buckets?: Record<string, BucketItem>;
  bucketByConv?: Record<string, string | undefined>;
  plan?: Parameters<typeof groupSessionsByPlan>[1] & { plans?: Record<string, PlanItem> };
  org?: OrgLensSources;
  /** The Project view's sessions with no project (ui.inbox_no_project): by folder unless 'together'. */
  noProject?: NoProjectGrouping;
  namedMachine?: (deviceId: string) => boolean;
  machineName?: (deviceId: string) => string;
  triggerRows?: TriggerRow[];
  /** Stashed and closed rows a trigger may claim (its resting home). */
  hidden?: InboxSession[];
};

/** The lenses the phone draws as groups. */
export const LENS_MODES: readonly InboxViewMode[] = ['bucket', 'plan', 'project', 'goal', 'reports', 'machine', 'trigger'];

const folderGroups = (prefix: string, groups: Array<{ name: string; items: InboxSession[] }>): LensGroup[] =>
  groups.map(({ name, items }) => ({ key: `${prefix}_${name}`, label: name, items, tone: name === 'other' ? 'other' : 'label' }));

/**
 * A lens's groups in drawing order, each in the chosen sort with its pinned
 * rows first (a plan or a role's group opens with its lead), the folder tier
 * after. Keys are the desktop's fold keys, so a group folded there is folded
 * here. Null for a mode that is not a lens (Status, the flat lists, Browser).
 */
export function lensGroups(input: LensGroupInputs): LensGroup[] | null {
  const { mode, rows } = input;
  const sorted = (items: InboxSession[], leadFirst = false) =>
    arrangeRows(items, input.arrange, { placeOf: input.placeOf, pinsLead: true, leadFirst });
  const arranged = (groups: LensGroup[], leadOf: (g: LensGroup) => boolean = () => false) =>
    groups.map((g) => ({ ...g, items: sorted(g.items, leadOf(g)) }));

  if (mode === 'bucket') {
    const { labelGroups, projectGroups } = groupSessionsForLabelView(rows, input.buckets ?? {}, input.bucketByConv ?? {});
    return arranged([
      ...labelGroups.map(({ bucket, items }): LensGroup => ({ key: `bucket_${bucket._id}`, label: bucket.name, items, tone: 'label' })),
      ...folderGroups('bucketproj', projectGroups),
    ]);
  }
  if (mode === 'plan') {
    const { planGroups, projectGroups } = groupSessionsByPlan(rows, input.plan ?? {});
    const plans = planGroups.map((g): LensGroup => ({ key: `plan_${g.key}`, label: g.label, items: g.items, tone: 'plan' }));
    return [...arranged(plans, () => true), ...arranged(folderGroups('planproj', projectGroups))];
  }
  if (isOrgLensMode(mode)) {
    if (!input.org) return [];
    const { groups, projectGroups } = groupSessionsForOrgLens(mode, rows, input.org, input.noProject);
    const leads = new Set(groups.filter((g) => g.lead).map((g) => `${mode}_${g.key}`));
    return [
      ...arranged(
        groups.map((g): LensGroup => ({ key: `${mode}_${g.key}`, label: g.label, items: g.items, tone: mode === 'goal' && g.key.startsWith('goal:') ? 'goal' : mode === 'project' && g.key === 'other' ? 'other' : 'lens' })),
        (g) => leads.has(g.key),
      ),
      ...arranged(folderGroups(`${mode}proj`, projectGroups)),
    ];
  }
  if (mode === 'machine') {
    const { machineGroups, projectGroups } = groupSessionsByMachine(rows, input.namedMachine ?? (() => false));
    return arranged([
      ...machineGroups.map(({ deviceId, items }): LensGroup => ({ key: `machine_${deviceId}`, label: input.machineName?.(deviceId) ?? deviceId, items, tone: 'lens' })),
      ...folderGroups('machineproj', projectGroups),
    ]);
  }
  if (mode === 'trigger') {
    // Each trigger with the sessions it drives (its home, or its runs), the
    // rest by folder. A trigger with no session to show has no group here;
    // the list's footer lists every trigger.
    const { triggerGroups, rest } = groupSessionsByTrigger(input.triggerRows ?? [], rows, { hidden: input.hidden });
    const { projectGroups } = groupSessionsForLabelView(rest, {}, {});
    return arranged([
      ...triggerGroups.filter((g) => g.items.length > 0).map((g): LensGroup => ({ key: `trigger_${g.key}`, label: taskDisplayTitle(g.row.task), items: g.items, tone: 'lens' })),
      ...folderGroups('triggerproj', projectGroups),
    ]);
  }
  return null;
}
