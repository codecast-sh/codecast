// The line an empty page shows when it is empty only because no machine is
// connected (ct-108879): it says so and starts setup right there. Nothing
// when a machine is connected, or before the viewer is known. Built from
// inline elements so it can sit inside an empty state's <p>.
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { useMachineConnected } from "../hooks/useMachineConnected";

export function NoMachineNote({ className = "" }: { className?: string }) {
  if (useMachineConnected() !== false) return null;
  return (
    <span className={`flex flex-col items-center gap-1.5 text-center text-[12px] text-sol-text-dim ${className}`} data-no-machine-note>
      <span>No machine connected yet.</span>
      <Link href="/settings/cli" className="inline-flex items-center gap-1 text-sol-cyan hover:underline">
        Set up a machine
        <ArrowRight className="w-3 h-3" />
      </Link>
    </span>
  );
}
