// ct-104894: a conversation switch made by a click reads no layout inside the
// click. Run with `bun perf/switchClick.ts` from packages/web; exits 1 while
// the click forces layout.
//
// React renders a click's update, its layout effects and its passive effects
// synchronously inside the event handler, so any geometry read there runs
// after the transcript's DOM was swapped and forces the browser to lay out the
// whole page before the click returns: the replay's `DIV#root.onclick` long
// frames (240-770 ms, up to 383 ms of it forced layout). Measurements belong
// after the frame (rAF, a ResizeObserver).
//
// The check reuses the perf harness's world (jsdom with counted geometry, the
// 2,000-session store, the warm 200-message switch) without changing it: the
// harness module is loaded with the workload below appended, so it can reach
// the harness's own root and read counter. It lives in its own file so the
// fix flow can run it against the code as it was before any fix.
import { plugin } from "bun";
import { deepStrictEqual } from "node:assert/strict";

const EXTENSION = `
// The warm switch, as a click makes it: rendered inside one synchronous act,
// as React flushes a sidebar card's click. Returns the layout reads made in
// that turn, per run; the rest of the switch settles after, outside the click.
export async function switchClickReads(runs: number): Promise<string[][]> {
  const { InboxConversation } = await import("../app/inbox/QueuePageClient");
  await seedStore(2000);
  const [a, b] = [convId(1), convId(2)];
  for (const id of [a, b]) useInboxStore.getState().setMessages(id, messages(id, 200), { hasMoreAbove: true, initialized: true });
  mount();
  const painted = (id: string) => until(() => host.textContent!.includes(\`Last line of answer 199 in \${id.slice(-6)}\`), \`conversation \${id} to paint\`);
  // The same tree mount() renders, so the click's render reconciles rather than remounting.
  const clickTree = (node: any) => (
    <ConvexProviderWithAuth client={convex} useAuth={useAuth}>
      <MemoryRouter>
        <Profiler id="perf" onRender={(_id, _phase, actualDuration) => { commits++; renderMs += actualDuration; commitMs.push(actualDuration); }}>{node}</Profiler>
      </MemoryRouter>
    </ConvexProviderWithAuth>
  );
  let current = a;
  for (const id of [a, b, a]) {
    current = id;
    await render(<InboxConversation sessionId={id} isIdle autoFocusInput={false} />);
    await painted(id);
    await settle();
  }
  const out: string[][] = [];
  for (let i = 0; i < runs; i++) {
    current = current === a ? b : a;
    const start = layoutReads.length;
    act(() => { root.render(clickTree(<InboxConversation sessionId={current} isIdle autoFocusInput={false} />)); });
    out.push(tally(layoutReads.slice(start)));
    await painted(current);
    await settle();
  }
  return out;
}
`;

plugin({
  name: "perf-harness-switch-click",
  setup(build) {
    build.onLoad({ filter: /[\\/]perf[\\/]harness\.tsx$/ }, async (args) => ({
      contents: (await Bun.file(args.path).text()) + EXTENSION,
      loader: "tsx",
    }));
  },
});

const { switchClickReads } = (await import("./harness")) as unknown as { switchClickReads: (runs: number) => Promise<string[][]> };
const runs = await switchClickReads(2);
try {
  for (const sites of runs) deepStrictEqual({ clickLayoutReads: sites }, { clickLayoutReads: [] });
  console.log("pass  a conversation switch made by a click reads no layout inside the click");
  process.exit(0);
} catch (err) {
  console.log(`FAIL  a conversation switch made by a click reads no layout inside the click\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
