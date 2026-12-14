// The page perf/menuRestyle.ts presses: the inbox rail's real Group by menu,
// and a plain menu from the shared dropdown, above 3,000 inbox-sized rows
// whose text is colored through a CSS variable, as every themed element in
// the app is.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { InboxGroupMenu } from "../../components/InboxArrangeMenus";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { TooltipProvider } from "../../components/ui/tooltip";
import type { InboxGroup } from "../../store/clientPrefsTypes";

const ROWS = 3000;

function Page() {
  const [group, setGroup] = useState<InboxGroup>("status");
  return (
    <TooltipProvider>
      <div style={{ height: "100vh", overflow: "auto" }}>
        <div style={{ display: "flex", gap: 8 }}>
          <InboxGroupMenu value={group} groups={["none", "status", "plan", "project"]} onChange={setGroup} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild><button type="button" data-plain-menu>More</button></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem>Rename</DropdownMenuItem>
              <DropdownMenuItem>Archive</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {Array.from({ length: ROWS }, (_, i) => (
          <div key={i} className="probe-row"><span>Session {i}</span><span><b>{i % 7}</b> messages</span></div>
        ))}
      </div>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Page />);
