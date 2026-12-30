import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class TemporaryThreadStorageError extends Schema.TaggedError<TemporaryThreadStorageError>()(
  "TemporaryThreadStorageError",
  {
    operation: Schema.Literals(["locate", "release", "finish", "sweep"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} the storage of a temporary thread.`;
  }
}

/**
 * The model that writes a thread's title. A temporary thread's words go only to the provider that
 * already has them.
 */
export const textModelFor = (
  thread: Pick<OrchestrationV2AppThread, "temporary" | "modelSelection">,
  preferred: ModelSelection,
) =>
  thread.temporary === undefined || thread.modelSelection.instanceId === preferred.instanceId
    ? preferred
    : thread.modelSelection;

type StoredThread = Pick<OrchestrationV2AppThread, "temporary" | "lineage">;

/**
 * The folder that holds everything a provider stores for a temporary thread and the forks, side
 * chats and subagents that grew from it. The last of them to be deleted takes the folder along.
 */
export class TemporaryThreadStorage extends Context.Reference<{
  /** Undefined for a thread that shares its provider's ordinary storage. */
  readonly directoryFor: (
    thread: StoredThread,
  ) => Effect.Effect<string | undefined, TemporaryThreadStorageError>;
  /**
   * Before a deleted thread's purge: ends its provider process and removes an unshared folder.
   * The caller closes the folder's sessions first, or they would report the ended process as lost.
   */
  readonly release: (
    threadId: ThreadId,
    closeSessions: (directory: string) => Effect.Effect<void, Error>,
  ) => Effect.Effect<void, TemporaryThreadStorageError>;
  /** After the purge: clears the deleted text from the write-ahead log too. */
  readonly finish: (threadId: ThreadId) => Effect.Effect<void, TemporaryThreadStorageError>;
}>("t3/orchestration-v2/TemporaryThreadStorage", {
  defaultValue: () => ({
    directoryFor: (thread) =>
      thread.temporary === undefined
        ? Effect.undefined
        : Effect.fail(new TemporaryThreadStorageError({ operation: "locate" })),
    release: () => Effect.void,
    finish: () => Effect.void,
  }),
}) {}

/**
 * Where this provider keeps the thread: undefined for its ordinary storage, which a kept thread uses
 * once it has moved to a provider without temporary threads.
 */
export const directoryIn = Effect.fn("TemporaryThreadStorage.directoryIn")(function* (
  storage: Pick<Context.Service.Shape<typeof TemporaryThreadStorage>, "directoryFor">,
  adapter: ProviderAdapter.ProviderAdapter["Service"],
  thread: StoredThread | null,
) {
  if (thread?.temporary === undefined) return undefined;
  const { sessions } = yield* adapter.getCapabilities();
  if (sessions.temporaryThreads !== undefined) return yield* storage.directoryFor(thread);
  if (!thread.temporary) return undefined;
  return yield* new TemporaryThreadStorageError({ operation: "locate" });
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const root = path.join(stateDir, "temporary-threads");

  const failAs =
    (operation: TemporaryThreadStorageError["operation"]) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((cause) => new TemporaryThreadStorageError({ operation, cause })),
      );

  // Hashed, because a delegated thread's id can be longer than a file name may be.
  const folderName = (rootThreadId: string) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(rootThreadId))
      .pipe(Effect.map((hash) => hash.slice(0, 32)));

  const liveRoots = sql<{ readonly root_thread_id: string }>`
    SELECT DISTINCT json_extract(payload_json, '$.lineage.rootThreadId') AS root_thread_id
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.temporary') END)
        IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);

  const discard = Effect.fn("TemporaryThreadStorage.discard")(function* (name: string) {
    const directory = path.join(root, name);
    for (const instanceId of yield* registry.list()) {
      const adapter = yield* registry.get(instanceId).pipe(Effect.orElseSucceed(() => null));
      yield* adapter?.retireIsolatedStorage?.(directory) ?? Effect.void;
    }
    yield* fileSystem.remove(directory, { recursive: true, force: true });
  });

  const directoryFor = Effect.fn("TemporaryThreadStorage.directoryFor")(function* (
    thread: StoredThread,
  ) {
    if (thread.temporary === undefined) return undefined;
    return path.join(root, yield* folderName(thread.lineage.rootThreadId));
  }, failAs("locate"));

  const release = Effect.fn("TemporaryThreadStorage.release")(function* (
    threadId: ThreadId,
    closeSessions: (directory: string) => Effect.Effect<void, Error>,
  ) {
    const thread = yield* projectionStore.findThread(threadId);
    if (thread === null || thread.temporary === undefined || thread.deletedAt === null) return;
    const { rootThreadId } = thread.lineage;
    if ((yield* liveRoots).some((row) => row.root_thread_id === rootThreadId)) return;
    const name = yield* folderName(rootThreadId);
    yield* closeSessions(path.join(root, name));
    yield* discard(name);
  }, failAs("release"));

  const finish = Effect.fn("TemporaryThreadStorage.finish")(function* (threadId: ThreadId) {
    const thread = yield* projectionStore.findThread(threadId);
    if (thread === null || thread.temporary === undefined) return;
    // Fails while another reader or writer holds the log, so that the purge runs again later.
    const [checkpoint] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
    if (checkpoint?.busy === 1) {
      return yield* new TemporaryThreadStorageError({ operation: "finish" });
    }
  }, failAs("finish"));

  // Catches a folder whose removal a crash or an exhausted retry left undone.
  const sweep = Effect.gen(function* () {
    // Listed before the threads are read, so a folder made meanwhile is not mistaken for a leftover.
    const names = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    const live = yield* liveRoots;
    const keep = new Set(yield* Effect.forEach(live, (row) => folderName(row.root_thread_id)));
    yield* Effect.forEach(names, (name) => (keep.has(name) ? Effect.void : discard(name)), {
      discard: true,
    });
  }).pipe(Effect.withSpan("TemporaryThreadStorage.sweep"), failAs("sweep"));

  return { directoryFor, release, finish, sweep };
});

export const layer = Layer.effect(
  TemporaryThreadStorage,
  Effect.gen(function* () {
    const { sweep, ...storage } = yield* make;
    yield* sweep.pipe(
      Effect.catch((error) => Effect.logWarning(error.message, { cause: error.cause })),
      Effect.forkScoped,
    );
    return storage;
  }),
);
