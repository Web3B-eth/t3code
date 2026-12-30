import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "vite-plus/test";
import { newGroupFor } from "./threadGroups.ts";

it("does not name a group after a temporary thread", () => {
  const thread = {
    title: "Private question",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
  };
  assert.equal(newGroupFor(thread)?.name, "Private question");
  assert.equal(newGroupFor({ ...thread, temporary: true })?.name, "Thread group");
  // It can be made temporary again.
  assert.equal(newGroupFor({ ...thread, temporary: false })?.name, "Thread group");
});

it("keeps a Myanmar vowel sign with its letter when the name is cut", () => {
  const group = newGroupFor({
    title: `${"a".repeat(79)}ပါ`,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
  });
  assert.equal(group?.name, "a".repeat(79));
});
