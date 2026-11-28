// How an unattended session is told to work (docs/architecture/the-line.md
// L11), after its brief: a hand launches permissive, with the same bypass flags
// every daemon-started session gets, so the fence is the close of its briefing,
// the way a safe-mode trigger run carries SAFE_MODE_MANDATE (taskScheduler.ts).
// The text lives in the shared contracts; re-exported here for the CLI's own callers.
export { unattendedGuidance, applyUnattended } from "@codecast/shared/contracts";
