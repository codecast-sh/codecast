// The runner's confirmed bring-in (lib/sessionTagSend): while it is on its way
// the request card shows it busy, so a second press cannot start it again.
import { expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { bringingIn, bringIntoSession, subscribeBringIn } from "../sessionTagSend";

test("a bring-in is busy until the server answers, and says so to whoever listens", async () => {
  let answer!: (v: unknown) => void;
  const real = useInboxStore.getState().bringIntoSession;
  useInboxStore.setState({ bringIntoSession: (() => new Promise((r) => { answer = r; })) as any });
  let heard = 0;
  const off = subscribeBringIn(() => { heard++; });
  try {
    const done = bringIntoSession({ conversationId: "c1", people: [{ id: "u1", name: "Cy" }] });
    expect(bringingIn("c1", "u1")).toBe(true);
    expect(bringingIn("c1", "u2")).toBe(false);
    answer({ brought: [] });
    await done;
    expect(bringingIn("c1", "u1")).toBe(false);
    expect(heard).toBe(2);
  } finally {
    off();
    useInboxStore.setState({ bringIntoSession: real });
  }
});
