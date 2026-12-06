// The page perf/contextMenu/run.ts loads in a real Chrome: an app-shaped shell
// (body does not scroll; the transcript scrolls inside it) holding a long
// conversation, a sidebar of session cards, and the one right-click menu
// (components/ui/context-menu.tsx) exactly as the sidebar mounts it.
import * as React from "react";
import { createRoot } from "react-dom/client";
import { ContextMenu, CtxItem, CtxLabel, CtxSeparator, useContextMenu } from "../../components/ui/context-menu";

const ROWS = Number(new URLSearchParams(location.search).get("rows") ?? 1500);

function Message({ i }: { i: number }) {
  return (
    <div className="msg" data-role={i % 3 ? "assistant" : "user"}>
      <div className="msg-head"><span className="avatar">{i % 3 ? "A" : "U"}</span><span className="who">{i % 3 ? "Claude" : "You"}</span><time>{i}m</time></div>
      <div className="msg-body">
        <p>Paragraph {i} with <code>inline code</code>, a <strong>bold run</strong> and enough words to wrap across a couple of lines in the conversation column, the way a real reply does.</p>
        <ul><li>first point of message {i}</li><li>second point with <em>emphasis</em></li></ul>
        {i % 4 === 0 ? <pre><code>{`function f${i}(x) {\n  return x * ${i};\n}`}</code></pre> : null}
        {i % 5 === 0 ? <div className="tool"><span className="tool-name">Bash</span><span className="tool-arg">ls -la packages/web</span></div> : null}
      </div>
    </div>
  );
}

function App() {
  const menu = useContextMenu<string>();
  const [picked, setPicked] = React.useState<string | null>(null);
  return (
    <div className="shell">
      <aside className="sidebar">
        {Array.from({ length: 40 }, (_, i) => (
          <div key={i} className="card" data-card={i} onContextMenu={(e) => menu.open(e, `session-${i}`)}>
            <span className="dot" /> Session card {i} <span className="meta">{picked === `session-${i}` ? "picked" : "2h"}</span>
          </div>
        ))}
      </aside>
      <main className="transcript">
        {Array.from({ length: ROWS }, (_, i) => <Message key={i} i={i} />)}
      </main>
      <ContextMenu state={menu}>
        {(id) => (
          <>
            <CtxLabel>{id}</CtxLabel>
            <CtxItem onSelect={() => setPicked(id)}>Mark done</CtxItem>
            <CtxItem onSelect={() => setPicked(id)}>Pin</CtxItem>
            <CtxSeparator />
            <CtxItem danger onSelect={() => setPicked(id)}>Archive</CtxItem>
          </>
        )}
      </ContextMenu>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
