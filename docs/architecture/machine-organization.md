# Machine organization

A machine keeps its device ID and connection address when its display name changes. Session ownership, reservations and automation use those identifiers. A name a person sets lives in `devices.display_name`, which survives daemon heartbeats.

## Names

A person's computer carries their name and its role: "Ashot Main Mac". Every other machine is `<Team> <Pool> <number>`: "Codecast Worker 5", "Codecast Mac 1", "Union Line 4", "Codecast CI 2". One Mac with several logins adds the login: "Union Mac 1 Intern". A machine keeps its number when its size or current assignment changes; the assignment belongs in its reservation. Avoid task and plan IDs, IP addresses and the name of the laptop that created it.

New machines name themselves. `cast hosts create --like`, the clone button and autoscale all take the next number in the pool of the machine they copy, or of Codecast Worker when that machine has no number, (`nextHostName` in `packages/cli/src/hosts/create.ts`) as the instance's AWS name, `codecast-worker-9`, and every screen shows that as "Codecast Worker 9" (`deviceDisplayName`). A machine a person renamed still answers to its AWS name in `--device`. A CI pool host leaves the host registry once it is set up, so nothing reports its AWS name; `ci-pool-hosts.sh register` names it "Codecast CI 4" with `cast devices rename`, which names any machine of yours.

## Where machines show

Settings > Machines lists the computers a person sits at, then one row per pool with its machines behind it (`machinePools` in `packages/shared/contracts/deviceName.ts`). Local computers with numbered names, such as "MacBook Pro 14" and "MacBook Pro 16", stay computers unless a remote machine shares the pool or one Mac has several logins there. A short-lived CI machine joins the pool of its repository. Machines with sessions waiting are repeated at the top. The page groups by name; nothing else reads a name.

The shared `isInfrastructureMachine` rule recognizes a CI reservation, a remote machine whose reservation names CI as its job, one with line slots, and one kept for its records or switched off (a reservation that begins with "records" or "off"). Everyday pickers (`everydayMachines`) leave those out, along with machines out of service, and keep the session's current machine, an explicit pick and a move target. A machine reserved for any other job stays in the pickers with its reservation shown, because naming it is how it takes work. No session moves to a machine kept for its records or switched off, and none leaves a switched-off one (`packages/convex/convex/lib/machineChange.ts`). A machine kept for its records deletes nothing and takes no new work, but never holds back the sessions already on it: they recover from a usage limit, change account and move away as anywhere else. Hiding one refuses nothing: a new session that names a machine kept for its records still starts there, so starting none is a rule people keep. This changes no ownership, sharing, reservation or routing.

Machine lists keep them: `cast devices`, Settings > Machines, and the bulk move off a stuck machine, which offers them in a group of their own for a pick by hand and never as the default (`listedMachines`).

## Scaling

Autoscale is set on one open Linux host, its template (`cast hosts autoscale <id> on --max <n>`). When no awake open host has room for a cloud session it wakes a sleeping one, then launches another like the template up to the cap. Added hosts sleep when idle. A reserved machine is never woken, filled or copied by automatic placement.
