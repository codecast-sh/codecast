# Machine organization

A machine keeps its device ID and connection address when its display name changes. Session ownership and automation continue to use those identifiers. Human names belong in `devices.display_name`, which survives daemon heartbeats.

Use a person's name and physical role for their computers, such as “Ashot Main Mac”. Use team, purpose and a stable number for shared capacity, such as “Codecast Worker 1”, “Union CI 2” or “Union Line 4”. A general worker keeps its number when its instance size or current assignment changes. Avoid task IDs, private IP addresses and the name of the laptop that originally created it. Keep hostnames and connection details inside the expanded machine row.

Settings → Devices lists every machine of yours that is in service, dedicated workers included, then Inactive and Team machines. `cast devices` lists the same machines and marks inactive ones. A bulk move off a stuck machine offers dedicated workers in a group of their own, for a pick by hand and never as the default. Your own CI machines are not offered there.

The shared `isInfrastructureMachine` rule recognizes a CI reservation, or a remote machine with line slots or a reservation. Personal computers reserved for their owner's work remain ordinary choices. Machine names do not classify machines. A teammate receives the classification without the owner's reservation notes.

Everyday pickers (`everydayMachines`) omit infrastructure and machines out of service. They keep the current owner, the machine a new session resolves to and the move target, so a person always sees where a session runs. In the web composer, general cloud machines sit in a collapsed group. This presentation rule does not change ownership, sharing, reservations or automation routing.
