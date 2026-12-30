import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

/**
 * Thread management as an agent sees it: a temporary thread exists only for the agents of its own
 * family and the one that launched it. For everyone else, an outside or linked client included,
 * its id finds nothing.
 */
const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;

  const canSee = Effect.fn("temporaryThreadVisibility.canSee")(function* (
    target: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "temporary">,
  ) {
    if (target.temporary !== true) return true;
    const context = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    // T3 Code's own work, such as waking a parent, runs outside an agent's call.
    if (Option.isNone(context)) return true;
    const callerId = context.value.thread?.threadId;
    if (callerId === undefined) return false;
    if (callerId === target.id) return true;
    const caller = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
    if (caller?.lineage.rootThreadId === target.lineage.rootThreadId) return true;
    const launcher = yield* threads.getThreadRecords(target.id, []).pipe(
      Effect.map(({ thread }) => thread.launchedFrom?.threadId),
      Effect.orElseSucceed(() => undefined),
    );
    return launcher === callerId;
  });

  const withoutHidden = Effect.fn("temporaryThreadVisibility.withoutHidden")(function* (
    snapshot: OrchestrationV2ThreadShellSnapshot,
  ) {
    return {
      ...snapshot,
      threads: yield* Effect.filter(snapshot.threads, canSee),
      archivedThreads: yield* Effect.filter(snapshot.archivedThreads, canSee),
    };
  });

  const getThreadShell = Effect.fn("temporaryThreadVisibility.getThreadShell")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    return shell !== null && (yield* canSee(shell)) ? shell : null;
  });
  const getShellSnapshot = Effect.fn("temporaryThreadVisibility.getShellSnapshot")(function* (
    options?: Parameters<typeof threads.getShellSnapshot>[0],
  ) {
    return yield* withoutHidden(yield* threads.getShellSnapshot(options));
  });
  // Read inside a transaction and decoded later, so the rows are filtered once they are decoded.
  const readShellSnapshot = (options?: Parameters<typeof threads.readShellSnapshot>[0]) =>
    threads.readShellSnapshot(options).pipe(Effect.map(Effect.flatMap(withoutHidden)));
  const listProjectThreads = Effect.fn("temporaryThreadVisibility.listProjectThreads")(function* (
    input: Parameters<typeof threads.listProjectThreads>[0],
  ) {
    return yield* Effect.filter(yield* threads.listProjectThreads(input), canSee);
  });
  const getThreadRecords = Effect.fn("temporaryThreadVisibility.getThreadRecords")(function* <
    K extends ProjectionRecordField,
  >(threadId: ThreadId, fields: ReadonlyArray<K>, filter?: ProjectionRecordFilter) {
    const records = yield* threads.getThreadRecords(threadId, fields, filter);
    if (yield* canSee(records.thread)) return records;
    return yield* new OrchestratorProjectionError({
      threadId,
      cause: `Thread ${threadId} was not found.`,
    });
  });
  const getProjectThreadRecords = Effect.fn("temporaryThreadVisibility.getProjectThreadRecords")(
    function* <K extends ProjectionRecordField>(
      input: { readonly projectId: ProjectId; readonly threadId: ThreadId },
      fields: ReadonlyArray<K>,
      filter?: ProjectionRecordFilter,
    ) {
      const records = yield* threads.getProjectThreadRecords(input, fields, filter);
      if (yield* canSee(records.thread)) return records;
      return yield* new ThreadManagement.ThreadManagementThreadNotFoundError(input);
    },
  );

  return ThreadManagement.ThreadManagementService.of({
    ...threads,
    getThreadShell,
    getShellSnapshot,
    readShellSnapshot,
    listProjectThreads,
    getThreadRecords,
    getProjectThreadRecords,
  });
});

export const layer = Layer.effect(ThreadManagement.ThreadManagementService, make);
