import { test } from "bun:test";
import { runHibernationChild } from "./fixtures/runHibernationChild";
import { expectChildTestsPassed } from "../../test-helpers/childTests";

test("PR tabs load, retry and render live store details", async () => {
  const result = await runHibernationChild(["test", `${import.meta.dir}/fixtures/usePRDetails.tsx`], 180_000);
  expectChildTestsPassed(result, 5);
}, 185_000);
