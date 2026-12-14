import { createRoot } from "react-dom/client";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
const q = new URLSearchParams(location.search);
const N = Number(q.get("n") ?? 3000);
const modal = q.get("modal") !== "0";
function App() {
  return (
    <div style={{ height: "100vh", overflow: "auto" }}>
      <DropdownMenu modal={modal}>
        <DropdownMenuTrigger asChild><button data-sv-group-menu>Group by</button></DropdownMenuTrigger>
        <DropdownMenuContent align="start"><DropdownMenuItem>None</DropdownMenuItem><DropdownMenuItem>Status</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
      {Array.from({ length: N }, (_, i) => (<div key={i} className="row"><span>Session {i}</span><span><b>{i % 7}</b> msgs</span></div>))}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
