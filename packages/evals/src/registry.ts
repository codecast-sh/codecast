import type { SurfaceImpl, SurfaceMeta } from './surface';
import { surfaceDir } from './surface';
import { echoMeta } from './testSurface';
import { meta as anchorBrief } from './surfaces/anchorBrief/meta';
import { meta as ask } from './surfaces/ask/meta';
import { meta as automaticReview } from './surfaces/automaticReview/meta';
import { meta as callSummary } from './surfaces/callSummary/meta';
import { meta as cardReader } from './surfaces/cardReader/meta';
import { meta as cardWrite } from './surfaces/cardWrite/meta';
import { meta as cardUntil } from './surfaces/cardUntil/meta';
import { meta as changesEdition } from './surfaces/changesEdition/meta';
import { meta as changesStory } from './surfaces/changesStory/meta';
import { meta as closeAdvice } from './surfaces/closeAdvice/meta';
import { meta as decide } from './surfaces/decide/meta';
import { meta as expectations } from './surfaces/expectations/meta';
import { meta as ground } from './surfaces/ground/meta';
import { meta as guidance } from './surfaces/guidance/meta';
import { meta as handoff } from './surfaces/handoff/meta';
import { meta as insight } from './surfaces/insight/meta';
import { meta as limits } from './surfaces/limits/meta';
import { meta as intentRead } from './surfaces/intentRead/meta';
import { meta as messageGist } from './surfaces/messageGist/meta';
import { meta as orgReview } from './surfaces/orgReview/meta';
import { meta as priorityListener } from './surfaces/priorityListener/meta';
import { meta as priorityPass } from './surfaces/priorityPass/meta';
import { meta as reviewNote } from './surfaces/reviewNote/meta';
import { meta as roleWake } from './surfaces/roleWake/meta';
import { meta as route } from './surfaces/route/meta';
import { meta as sessionNarrative } from './surfaces/sessionNarrative/meta';
import { meta as settle } from './surfaces/settle/meta';
import { meta as suggest } from './surfaces/suggest/meta';
import { meta as title } from './surfaces/title/meta';

// Every surface's meta, statically: light, so `stale` and `status` answer
// without loading a single implementation. Implementations load on demand.

const PHASE1: SurfaceMeta[] = [settle, title, insight, callSummary, ask, handoff, suggest, changesStory, changesEdition, route, ground, automaticReview, cardReader, cardWrite, cardUntil, orgReview, roleWake, anchorBrief, expectations, guidance, limits, decide, reviewNote, intentRead, closeAdvice, messageGist, sessionNarrative, priorityPass, priorityListener];

/** The test surface joins only when a test asks for it. */
export const testMode = (): boolean => process.env.CODECAST_EVALS_TEST === '1';

export function surfaces(): SurfaceMeta[] {
  return testMode() ? [...PHASE1, echoMeta] : PHASE1;
}

export function surfaceMeta(id: string): SurfaceMeta | null {
  return surfaces().find((s) => s.id === id) ?? null;
}

const loaded = new Map<string, SurfaceImpl>();

export async function loadSurface(id: string): Promise<SurfaceImpl> {
  const hit = loaded.get(id);
  if (hit) return hit;
  if (!surfaceMeta(id)) throw new Error(`no surface ${id}`);
  const impl = id === 'echo' ? (await import('./testSurface')).echoImpl : ((await import(`./surfaces/${surfaceDir(id)}/index.ts`)) as { default: SurfaceImpl }).default;
  loaded.set(id, impl);
  return impl;
}

/** The one line every bad ref answers with: each surface's ref forms. */
export async function refFormsLine(): Promise<string> {
  const forms = await Promise.all(surfaces().map(async (s) => (await loadSurface(s.id)).refForms));
  return `${forms.join('; ')}; every surface also takes <surface>@fixture:<case>`;
}
