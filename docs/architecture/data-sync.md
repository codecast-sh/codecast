# Data sync: folders outside a repo, on every machine

Some tools keep their data in your home directory, outside any checkout. Codecast's evals keep frozen moments in `~/.local/share/codecast/evals/freezes` and their snapshots beside them. An agent on a cloud host needs the same data the laptop made. Data sync keeps such folders the same on every machine of one person: both Macs and every cloud host, with or without the repo checked out. Decided in sd-3605 (through codecast's own storage, not a git repo per folder and not the one-way home mirror).

## Which folders

A repo declares a folder in `.codecast/workspace.toml`:

```toml
[host]
data = ["~/.local/share/<tool>/<dir>"]
```

`cast datasync add <dir>` registers one with no manifest. Either way the server records the folder for the person (`data_folders`), and from then on every machine of theirs syncs it. A folder must sit at least two levels under `$HOME` and outside credential and agent folders (`.ssh`, `.aws`, `.codecast`, `.claude` and the like); `packages/shared/contracts/dataSync.ts` holds the rule both sides enforce.

The daemon finds declarations in the repos of its codecast panes (`@codecast_project_path`); `cast datasync now` also reads the repo it runs in.

## The index

`convex/dataSync.ts` keeps one row per file (`data_files`): path, sha256, size, the writer's mtime, a tombstone flag, and the storage id of its bytes. Every write takes a `seq` that only grows per person, so a machine reads every change past the last one it saw. Bytes live in Convex storage, deduplicated by sha256; a commit that names uploaded bytes is checked against the storage's own size and sha256, and bytes no row points to any more are deleted. Limits: 25 MiB a file, 2 GiB a person. A hold changes both: some changes are not passed on, and the held list keeps its bytes.

## The hold

While one of a person's machines is reserved with a purpose that starts with "records", their folders pass on only new files. A machine still sends what it has, and `commit` decides:

- A file whose path the index has never seen gets a row and reaches every machine.
- A deletion or a changed file leaves the row as it is and goes on the held list (`data_sync_held`) with the machine that sent it. No other machine receives it.
- The reserved machine's own token is refused, so its files stay as they are.

The first commit or folder declaration under such a reservation writes the hold onto the person's folder rows, and it then lasts until it is switched off by hand (`setHold`), also after the reservation is removed. What was held is not carried out when it ends. `data_sync_switches` keeps every switch, and `cast datasync hold` prints them.

A held deletion stays open until the file comes back on the machine that deleted it. An edit or a resend from another machine does not close it.

A row counts as new only while its `new_seq` equals its `seq`. A backend without the hold gives a row a new `seq` when it rewrites it, so the row stops being new and the hold keeps it back.

### After the hold

Switching the hold off passes nothing on by itself. What a machine would send first may be weeks old: it was off, lost its state file, or is a copy of another one. So each machine goes on as if the hold were on, sending and receiving only new files, until it has compared every file with the index once (`catchUp`, read by step 3 of a pass). Its state file then names that switch, its own device id and its cursor. Without all three it compares again. A `cast` that does not know the comparison never leaves this state.

The comparison settles each file:

- The same content on both sides: agreed, nothing is written.
- A shared version the machine moved past or never got: it is sent again. A different file here is set aside first.
- This machine's own change on the held list: an older one gives way to the shared version and is set aside, a newer one stays here, apart from the shared file, until somebody picks.
- This machine's own deletion on the held list: the file stays away here and stays everywhere else.
- A deletion from before the switch: carried out nowhere. The machines that still have the file keep it.

After that a machine sends deletions and changes again, and each names the version it was made from. The server writes a change only when that is the shared version it replaces (`verdictOf`). A change made from another version, or a file older than the shared one, goes on the held list. When the shared version is newer than what the machine has read, nothing is written and its next pass settles the two. A deletion or an edit at a path whose row is an old deletion takes no other machine's file: the deletion writes nothing, and a machine that gets the edit sets its own file aside.

### Picking from the list

`cast datasync apply <id> --reason <why>` makes one entry the shared version, or deletes the file for a deletion. `cast datasync keep <id> --reason <why>` keeps the shared version, closes the entry and sends the shared file to the machine the entry came from. Both go through `decideHeld` (`convex/dataSyncPicks.ts`), which is refused while the hold is on, touches only the entries it is given, and first keeps on the list what loses its place, so a pick can be taken back with another. A deletion is not applied when the shared file has changed since.

The person gets a notification (`shared_folders`) when the hold is switched, when a pick replaces a version, when a machine that caught up had files replaced or has entries waiting, and at most once a day when machines replace versions from before the switch.

### Switching it off

1. Read the list: `cast datasync held --all`.
2. Remove the reservation of each machine whose shared folders are present and readable. Its own token stays refused until then.
3. A person switches it off, by saying yes to `cast datasync hold --off --yes --reason <why>`.
4. Each machine compares its files by itself. No machine has to sync before the switch.
5. Pick from the list with `apply` and `keep`.

The held list also keeps the server's own version when a commit replaces one from before the switch. For a changed file it keeps each machine's first version and then one an hour. The list has no upper limit and does not count toward the 2 GiB; `heldTotals` gives its size, `heldChanges` its entries and `heldFile` the bytes one of them names.

`cast datasync held` prints the list and `cast datasync get <id>` downloads a file from it, a deleted one included. It writes under `~/.codecast/data-sync/held/` or to the place `--output` names, and leaves the list and the shared folder as they are.

`convex/lib/dataSyncHold.ts` holds the rules, and the comment at `setHold` the order for switching it off.

A backend without this code would end the hold, so `deploy.sh` and the dev watcher refuse a tree without the table `data_sync_held`, whatever production has (`packages/convex/scripts/held-list.ts`). That includes the change flow's Land when it sends main out again after a failed landing: production keeps the hold, and the change that carries it is landed again.

These can still take the hold off:

- a dev watcher that runs code from before that check (bf4a3af0e, Dec 28, 2026): one started earlier, or one from an older checkout that cannot fetch main. A current watcher pushes nothing while `git fetch` fails, and an older checkout's `deploy.sh` refuses, because the checkout is behind main
- a raw convex command, or `run.sh --push` from an older checkout; a current `run.sh` refuses `--push`

The push record then lists `fn:dataSync:heldTotals`, `fn:dataSync:heldChanges`, `fn:dataSync:setHold` and `table:data_sync_held` as dropped. To repair it, run `packages/convex/deploy.sh` from current main. What reached other machines in between stays there.

A missing record, or one that names no drops, does not prove the hold stayed:

- Recorded without lists: a watcher's push that could not read production or its own tree.
- Not recorded: a watcher started before Nov 23, 2026 (ce1a70f493), or whose cast is missing, signed out, offline or older than `cast ship mark --via`; a push that exits with an error, even if part of it went out; a raw convex command.
- Taken off the record: drops that a later push by the same watcher puts back at the same commit.

## A pass

`packages/cli/src/dataSync/engine.ts`, under a lock, from the daemon within seconds of a change here (a watcher on each folder) or on another machine (its subscription to `dataSync:head`), and every minute besides (`dataSync/loop.ts` spawns `cast datasync now --quiet`, so hashing never runs on the daemon's event loop):

After a hold, a third step compares every file with the index once (see above).

1. Read the changes since the cursor and apply each. The state file (`~/.codecast/data-sync/state.json`) records, per file, the version this machine and the index last agreed on. A row that differs from that version is a change from another machine; a row that matches it is this machine's own commit coming back.
2. Walk each folder and send what differs from the agreed version: new and edited files, and deletions.

A file only one side changed takes that side's version. A file both changed takes the newer write, and the other copy goes to `~/.codecast/data-sync/conflicts/`. A file written in the last two seconds, or named `*.tmp`, waits for the next pass. Change detection trusts a file whose size, mtime, ctime and inode all match the agreed version; anything else is hashed.

## Rollout

Cloud hosts run released binaries, so a host syncs once its `cast` carries `datasync`. The `[host] data` key is new: a `cast` older than the parser rejects a manifest that uses it, so a repo adds the key only after the release that reads it. Until then `cast datasync add` registers the folder.
