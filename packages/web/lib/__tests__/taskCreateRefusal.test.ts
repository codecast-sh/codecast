import { afterEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { createTaskAndAdopt, setTaskErrorReporter } from "../taskActions";

// The phone's reporter asks the error whether the dispatch failure line already said it.
describe("a refused task create", () => {
  afterEach(() => setTaskErrorReporter(() => {}));

  it("reports its reason and hands the error to the reporter", async () => {
    const refusal = new Error("Uncaught Error: Plan is archived");
    useInboxStore.setState({ createTask: (() => Promise.reject(refusal)) as any } as any);
    const seen: Array<[string, unknown]> = [];
    setTaskErrorReporter((m, e) => seen.push([m, e]));
    expect(await createTaskAndAdopt({ title: "t" } as any)).toBeNull();
    expect(seen).toEqual([["Plan is archived", refusal]]);
  });
});
