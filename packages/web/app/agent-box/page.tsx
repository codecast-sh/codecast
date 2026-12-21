"use client";

// /agent-box — the floating agent box, in the shell's box window (main.js "The
// agent box"). It needs no sign-in and reads nothing: the picture it takes
// goes to the compose popup, which is where the session starts.
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { AgentBox } from "../../components/agentBox/AgentBox";

export default function AgentBoxPage() {
  return (
    <ErrorBoundary name="Agent box" level="inline" fallback={null}>
      <div className="h-screen w-screen p-1">
        <AgentBox />
      </div>
    </ErrorBoundary>
  );
}
