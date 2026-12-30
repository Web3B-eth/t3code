import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as TemporaryThreadVisibility from "./temporaryThreadVisibility.ts";

const temporary = ThreadId.make("temporary");
const child = ThreadId.make("temporary-child");
const outsider = ThreadId.make("outsider");
const launched = ThreadId.make("launched");
const projectId = ProjectId.make("project");
const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
  { ...liveThreadShell(temporary), temporary: true },
  {
    ...liveThreadShell(child),
    temporary: true,
    lineage: {
      parentThreadId: temporary,
      relationshipToParent: "subagent",
      rootThreadId: temporary,
    },
  },
  liveThreadShell(outsider),
  { ...liveThreadShell(launched), temporary: true },
];

const recordsOf = (threadId: ThreadId) =>
  Effect.succeed({
    thread: {
      ...shells.find(({ id }) => id === threadId),
      ...(threadId === launched ? { launchedFrom: { threadId: child } } : {}),
    },
  });

const layerThreads = Layer.succeed(ThreadManagement.ThreadManagementService, {
  getThreadShell: (threadId: ThreadId) =>
    Effect.succeed(shells.find(({ id }) => id === threadId) ?? null),
  getShellSnapshot: () => Effect.succeed({ threads: shells, archivedThreads: shells }),
  readShellSnapshot: () =>
    Effect.succeed(Effect.succeed({ threads: shells, archivedThreads: shells })),
  listProjectThreads: () => Effect.succeed(shells),
  getThreadRecords: recordsOf,
  getProjectThreadRecords: ({ threadId }: { readonly threadId: ThreadId }) => recordsOf(threadId),
} as unknown as ThreadManagement.ThreadManagementService["Service"]);

/** What a caller learns about the temporary thread, through every read the toolkits use. */
const seenOf = Effect.fn(
  function* (temporary: ThreadId) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const snapshot = yield* threads.getShellSnapshot();
    const page = yield* Effect.flatten(threads.readShellSnapshot());
    const found = <E>(read: Effect.Effect<unknown, E>) =>
      read.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    return {
      shell: (yield* threads.getThreadShell(temporary)) !== null,
      listed: snapshot.threads.some(({ id }) => id === temporary),
      paged: page.threads.some(({ id }) => id === temporary),
      matched: (yield* threads.listProjectThreads({ includeSubagents: true })).some(
        ({ id }) => id === temporary,
      ),
      archived: snapshot.archivedThreads.some(({ id }) => id === temporary),
      records: yield* found(threads.getThreadRecords(temporary, [])),
      projectRecords: yield* found(
        threads.getProjectThreadRecords({ projectId, threadId: temporary }, []),
      ),
      others: snapshot.threads.some(({ id }) => id === outsider),
    };
  },
  Effect.provide(TemporaryThreadVisibility.layer.pipe(Layer.provide(layerThreads))),
);
const seen = seenOf(temporary);

const as = (caller: ThreadId | undefined) =>
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment"),
    requestNamespace: "test",
    thread: caller === undefined ? undefined : { threadId: caller },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  } as unknown as McpInvocationContext.McpInvocationScope);

it.effect("only a temporary thread's own family and its launcher can find it", () =>
  Effect.gen(function* () {
    const visible = {
      shell: true,
      listed: true,
      paged: true,
      matched: true,
      archived: true,
      records: true,
      projectRecords: true,
      others: true,
    };
    const hidden = {
      shell: false,
      listed: false,
      paged: false,
      matched: false,
      archived: false,
      records: false,
      projectRecords: false,
      others: true,
    };
    assert.deepStrictEqual(yield* seen.pipe(as(temporary)), visible);
    assert.deepStrictEqual(yield* seen.pipe(as(child)), visible);
    assert.deepStrictEqual(yield* seen.pipe(as(outsider)), hidden);
    assert.deepStrictEqual(yield* seen.pipe(as(undefined)), hidden, "an outside client");
    assert.deepStrictEqual(yield* seen, visible, "T3 Code itself, outside any call");
    assert.deepStrictEqual(yield* seenOf(launched).pipe(as(child)), visible, "its launcher");
    assert.deepStrictEqual(yield* seenOf(launched).pipe(as(outsider)), hidden);
  }),
);
