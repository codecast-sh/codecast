# Machine organization

A machine keeps its device ID and connection address when its display name changes. Session ownership and automation continue to use those identifiers. Human names belong in `devices.display_name`, which survives daemon heartbeats.

Use a person's name and physical role for their computers, such as “Ashot Main Mac”. Use team, purpose and a stable number for shared capacity, such as “Codecast Worker 1”, “Union CI 2” or “Union Line 4”. A general worker keeps its number when its instance size or current assignment changes. Avoid task IDs, private IP addresses and the name of the laptop that originally created it. Keep hostnames and connection details inside the expanded machine row.

Settings groups personal computers, shared computers, general cloud machines, infrastructure and inactive machines. Rows expand to show their configuration. Cloud, shared and infrastructure groups start collapsed.

The shared `isInfrastructureMachine` rule recognizes a CI reservation, or a remote machine with line slots or a reservation. Personal computers reserved for their owner's work remain ordinary choices. Machine names do not classify machines. A teammate receives the classification without the owner's reservation notes.

Everyday pickers omit infrastructure and machines out of service. They retain the current owner, explicit selection and move target so an existing session always shows where it runs. General cloud machines remain available under a collapsed group. This presentation rule does not change ownership, sharing, reservations or automation routing.
