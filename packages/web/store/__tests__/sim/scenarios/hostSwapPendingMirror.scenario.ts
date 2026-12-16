// hostSwapPendingMirror (ct-93938, jx70wn8 11-17): the host closes while a
// follower's write is still in flight, so the host holds a mirror of it, and
// a follower is promoted through syncReplication.promoteToHost. Two shapes:
//   promoteWriter: the writing follower itself becomes the host;
//   promoteOther: another follower becomes the host while the writer's mirror
//   was on the closed host.
// After the swap the new host mounts its feeders and catches up; the catalog
// checks every window against the server at each settle (INV-sessions-mine),
// that no lock survives (INV-pending-locks) and that every cursor reaches its
// head (INV-cursors). The write must land and show in every window.
// The sim keeps the outbox in memory (no IndexedDB), so this covers the role
// change, not a reload from disk; the fuzz harness covers persist + reload.

import { scenario } from "../dsl";

scenario({ name: "hostSwapPendingMirror-promoteWriter", seeds: 8 }, async (w) => {
  w.user("ada");
  const s = w.session("ada", "s", { agentStatus: "idle" });
  const a = await w.device("ada", { followers: 2 });
  const [f1] = a.followers;
  await w.expect(f1).shows(s);

  // Not awaited: the stash's dispatch is in flight when the host closes.
  w.human(f1).stash(s);
  const next = await a.closeHost();
  if (next !== f1) throw new Error("expected the writing follower to be promoted");
  await w.settle();
  await w.daemon("ada").settles(s);
  await w.settle();
  for (const win of a.windows) await w.expect(win).hides(s);
});

scenario({ name: "hostSwapPendingMirror-promoteOther", seeds: 8 }, async (w) => {
  w.user("ada");
  const s = w.session("ada", "s", { agentStatus: "idle" });
  const a = await w.device("ada", { followers: 2 });
  const [f1, f2] = a.followers;
  await w.expect(f2).shows(s);

  // f2 writes; the host mirrors it; the host closes and f1 (not the writer) takes over.
  w.human(f2).stash(s);
  const next = await a.closeHost();
  if (next !== f1) throw new Error("expected the first follower to be promoted");
  await w.settle();
  await w.daemon("ada").settles(s);
  await w.settle();
  for (const win of a.windows) await w.expect(win).hides(s);
});
