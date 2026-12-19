// A checkout's remote address loses its userinfo at the one boundary every
// wrapped mutation's writes cross (functions.ts), whichever writer and whichever
// CLI version sent it: an older daemon sends `git remote get-url origin` as is,
// and a session's row is read by every teammate it is shared with.
// Pure; loads without the Convex runtime.
import { withNormalizedRemotes } from "@codecast/shared/contracts/remoteUrl";

function lastStripped(args: any[]): any[] {
  const last = args.length - 1;
  const value = withNormalizedRemotes(args[last]);
  return value === args[last] ? args : [...args.slice(0, last), value];
}

export function makeRemoteAddressDb(db: any): any {
  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    // The value is always the last argument, whichever overload the caller used.
    insert: (...args: any[]) => db.insert(...lastStripped(args)),
    patch: (...args: any[]) => db.patch(...lastStripped(args)),
    replace: (...args: any[]) => db.replace(...lastStripped(args)),
    delete: (...args: any[]) => db.delete(...args),
  };
}
