import { useState } from "react";
import { createRoot } from "react-dom/client";
import { InboxGroupMenu } from "../../components/InboxArrangeMenus";
import { TooltipProvider } from "../../components/ui/tooltip";
const N = Number(new URLSearchParams(location.search).get("n") ?? 3000);
function App() {
  const [g, setG] = useState<any>("status");
  return (
    <TooltipProvider>
      <div style={{ height: "100vh", overflow: "auto" }}>
        <InboxGroupMenu value={g} groups={["none", "status", "plan", "project"]} onChange={setG} />
        {Array.from({ length: N }, (_, i) => (
          <div key={i} className="row"><span>Session {i}</span><span><b>{i % 7}</b> msgs</span></div>
        ))}
      </div>
    </TooltipProvider>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
