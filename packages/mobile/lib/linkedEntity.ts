import { callPartDeepHref } from '@codecast/shared/contracts';
import { parseEntityUrl, parseSharedEntityUrl, type EntityType } from '@codecast/shared/entities';

/** The codecast object a URL names, as the pill to draw. A link carrying its
 *  share token, or a part of a call's recap (`?part=topic-2`), is the same
 *  object; its pill opens through the link itself, so the token or the part
 *  reaches the screen (web's EntityAwareLink does the same). */
export function linkedEntity(url: string): { type: EntityType; id: string; to?: string } | null {
  const ref = parseEntityUrl(url);
  if (ref) return ref.type === 'call' && callPartDeepHref(url, ref.id) ? { ...ref, to: url } : ref;
  const shared = parseSharedEntityUrl(url);
  return shared ? { type: shared.type, id: shared.id, to: url } : null;
}
