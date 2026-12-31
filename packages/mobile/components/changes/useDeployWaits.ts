// The targets a landed change waits to go out to (docs/architecture/changes.md CH2 press_deploy): the ones this person
// can send it to from here, by the web's own rule (web ship/Journey SessionTargets), and for every other, why not.
import { useMemo } from 'react';
import { useDeployTargets } from '@codecast/web/hooks/useSyncDeployTargets';
import { useT } from '@codecast/web/hooks/useI18n';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { pressLedger, sendPress, type Press } from '@codecast/web/lib/deploys/press';
import { productionOf, type DeployTargetRow } from '@codecast/web/lib/deploys/targets';
import { teamWorkspaceKey } from '@codecast/web/lib/workspaceScope';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { deployWhy } from '@/lib/changeScreen';
import { reviewSwitch } from '@/lib/reviewSwitch';

export type DeployWait = { name: string; /** Set where a press here sends it. */ press: (() => void) | null; /** Why not, where that is known. */ why: string | null };

export function useDeployWaits(change: CodeChangeView): DeployWait[] {
  const t = useT();
  const names = useMemo(() => (change.reach?.targets ?? []).filter((x) => x.state === 'waiting').map((x) => x.target), [change.reach]);
  const team = names.length && change.workspace.startsWith('team:') ? change.workspace.slice(5) : null;
  const { targets, deploys, productions, ready } = useDeployTargets(team ? teamWorkspaceKey(team) : null);
  const me = useInboxStore((s) => (s.currentUser as { name?: string } | null)?.name ?? 'You');
  const send = (target: DeployTargetRow) => {
    const p: Press = { target, action: 'deploy', of: null };
    reviewSwitch(pressLedger(p, deploys, productionOf(productions, target)), () => sendPress(p, team!, deploys, me));
  };
  return names.map((name) => {
    const target = targets.find((x) => x.name === name && x.repository.toLowerCase() === change.repository?.toLowerCase());
    // Nothing is said of a target whose row is still being read.
    if (!target) return { name, press: null, why: ready ? t('Not sent from Codecast') : null };
    const why = deployWhy(target, deploys, t);
    return { name, press: why ? null : () => send(target), why };
  });
}
