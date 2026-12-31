import { test } from "bun:test";
import { runHibernationChild } from "./fixtures/runHibernationChild";
import { expectChildTestsPassed } from "../../test-helpers/childTests";

test("repository objects persist as they are used and recover failed lookups", async () => {
  const result = await runHibernationChild(["test", `${import.meta.dir}/fixtures/repoObjectCache.tsx`], 180_000);
  expectChildTestsPassed(result, 8);
}, 185_000);
