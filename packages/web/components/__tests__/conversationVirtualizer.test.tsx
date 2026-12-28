import { test } from "bun:test";
import { runHibernationChild } from "../../hooks/__tests__/fixtures/runHibernationChild";
import { expectChildTestsPassed } from "../../test-helpers/childTests";

test("transcript resizing preserves geometry and progress without redundant renders", async () => {
  const child = await runHibernationChild(["test", "--timeout=60000", `${import.meta.dir}/fixtures/conversationVirtualizer.tsx`], 240_000);
  expectChildTestsPassed(child, 10);
}, 250_000);
