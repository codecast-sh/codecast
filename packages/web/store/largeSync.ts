// Pushes to a collection registered `large`. Its rows and locks are sharded, so
// the engine's own recipe applies them bucket by bucket (syncTable and
// syncRecord in inboxStore.ts route here). It must end as the flat path does,
// so an option the sharded recipe cannot honor is refused when the store loads:
// `altKey` by the engine, a `transform` here (its replacement rows would be
// dropped). `incomingLiftsExcludes` is honored by liftsExcludes.
import { createSyncEngine } from "@platform/engine";
import { CLIENT_SYNC_REGISTRY } from "./clientSyncRegistry";
import { isLargeStoreKey } from "./mutativeMiddleware";
import { OPTIONAL_INBOX_TIMESTAMPS } from "./syncProtocol";

type Opts = { transform?: unknown; incomingLiftsExcludes?: boolean; [option: string]: unknown };

export function createLargeSync(syncRegistry: Record<string, Opts>, isLarge: (key: string) => boolean = isLargeStoreKey) {
  for (const [key, opts] of Object.entries(syncRegistry)) {
    if (isLarge(key) && opts.transform) throw new Error(`[store] "${key}" is large; a sync transform is not supported on a sharded collection`);
  }
  const engine = createSyncEngine({ registry: CLIENT_SYNC_REGISTRY, syncRegistry, optionalClearFields: OPTIONAL_INBOX_TIMESTAMPS } as any);
  return {
    /** `incoming` is already normalized. `force`: a change lands whatever its
     *  updated_at says, and an unchanged push still keeps every identity. */
    syncTable(draft: any, field: string, incoming: any[], config: Opts): void {
      engine.syncTable(draft, field, incoming, { ...config, normalize: undefined, force: true } as any);
    },
    syncRecord: engine.syncRecord,
    /** Whether rows a push carries must first lift their own excludes. In an
     *  action before the push: the recipe reads its locks from committed state. */
    liftsExcludes: (field: string, opts?: Opts): boolean =>
      isLarge(field) && !!{ ...syncRegistry[field], ...opts }.incomingLiftsExcludes,
  };
}
