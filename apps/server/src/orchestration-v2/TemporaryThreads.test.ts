import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TemporaryThreadSupport } from "@t3tools/contracts/providerPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeMessage,
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TemporaryThreadStorage from "./TemporaryThreadStorage.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const byDefault = ProviderInstanceId.make("private");
const byChoice = ProviderInstanceId.make("optional");
const unsupported = ProviderInstanceId.make("codex");
const retired: Array<string> = [];

const makeAdapter = (instanceId: ProviderInstanceId, temporaryThreads?: TemporaryThreadSupport) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () =>
      Effect.succeed({
        ...CodexProviderCapabilities,
        sessions: {
          ...CodexProviderCapabilities.sessions,
          ...(temporaryThreads === undefined ? {} : { temporaryThreads }),
        },
      }),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process is needed here"),
    ...(temporaryThreads === undefined
      ? {}
      : {
          retireIsolatedStorage: (directory: string) => Effect.sync(() => retired.push(directory)),
        }),
  }) as unknown as ProviderAdapter.ProviderAdapter["Service"];

const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
  makeAdapter(byDefault, "default"),
  makeAdapter(byChoice, "optional"),
  makeAdapter(unsupported),
]);
const layerWith = (
  database: typeof SqlitePersistence.layerMemory,
  options: ProviderReplayHarness.ProviderReplayLayerOptions,
) =>
  Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry({ name: "temporary-threads" }, layerRegistry, {
      databaseLayer: database,
      ...options,
    }).pipe(Layer.provide(TemporaryThreadStorage.layer)),
    ProjectionMaintenance.layer,
    ProjectStore.layer,
  ).pipe(
    Layer.provideMerge(layerRegistry),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(database),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-temporary-threads-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
const layerTest = layerWith(SqlitePersistence.layerMemory, { runEffectWorker: false });

let commands = 0;
const nextCommandId = () => CommandId.make(`command:${(commands += 1)}`);

const create = Effect.fn("test.create")(function* (
  id: string,
  overrides: Partial<Extract<OrchestrationV2Command, { type: "thread.create" }>> = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(id);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: nextCommandId(),
    threadId,
    projectId: ProjectId.make("project"),
    title: "Private question",
    modelSelection: { instanceId: byDefault, model: "model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  });
  return threadId;
});

const settle = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({ type: "thread.settle", commandId: nextCommandId(), threadId }),
  );
const unsettle = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: nextCommandId(),
      threadId,
      reason: "user",
    }),
  );
const setTemporary = (threadId: ThreadId, enabled: boolean) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.temporary.set",
      commandId: nextCommandId(),
      threadId,
      enabled,
    }),
  );
const readThread = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) => store.getThread(threadId));

/** A side chat or subagent, as its parent's own commands would have made it. */
const addChild = Effect.fn("test.addChild")(function* (
  id: string,
  parentId: ThreadId,
  lineage: Partial<OrchestrationV2AppThread["lineage"]>,
) {
  const parent = yield* readThread(parentId);
  const events = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(id);
  yield* events.write({
    events: [
      {
        id: EventId.make(`created:${id}`),
        type: "thread.created",
        threadId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...parent,
          id: threadId,
          lineage: {
            rootThreadId: parent.lineage.rootThreadId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
            ...lineage,
          },
        },
      },
    ],
  });
  return threadId;
});

it.effect("makes the threads a person starts temporary where the provider does so by default", () =>
  Effect.gen(function* () {
    const started = yield* create("started");
    const chosenOff = yield* create("chosen-off", { temporary: false });
    const optional = yield* create("optional", {
      modelSelection: { instanceId: byChoice, model: "model" },
    });
    const chosenOn = yield* create("chosen-on", {
      modelSelection: { instanceId: byChoice, model: "model" },
      temporary: true,
    });
    const delegated = yield* create("by-agent", { createdBy: "agent" });

    assert.isTrue((yield* readThread(started)).temporary);
    assert.isUndefined((yield* readThread(chosenOff)).temporary);
    assert.isUndefined((yield* readThread(optional)).temporary);
    assert.isTrue((yield* readThread(chosenOn)).temporary);
    assert.isUndefined((yield* readThread(delegated)).temporary);

    const refused = yield* create("refused", {
      modelSelection: { instanceId: unsupported, model: "model" },
      temporary: true,
    }).pipe(Effect.flip);
    assert.include(userFacingDispatchErrorMessage(refused) ?? "", "would keep a copy");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps what a temporary thread's agent launches just as private", () =>
  Effect.gen(function* () {
    const parent = yield* create("parent");
    const launchedFrom = { threadId: parent, title: "Private question" };
    const launched = yield* create("launched", {
      createdBy: "agent",
      temporary: false,
      launchedFrom,
    });
    assert.isTrue((yield* readThread(launched)).temporary);
    yield* create("launched-elsewhere", {
      createdBy: "agent",
      modelSelection: { instanceId: unsupported, model: "model" },
      launchedFrom,
    }).pipe(Effect.flip);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a temporary thread's title from title models and push notifications", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const hidden = yield* create("hidden");
    const kept = yield* create("kept");
    yield* setTemporary(kept, false);
    const ordinary = yield* create("ordinary", { temporary: false });
    const titles = yield* store.getThreadTitles([hidden, kept, ordinary], {
      excludeTemporary: true,
    });
    assert.sameMembers(Object.keys(titles), [kept, ordinary]);
    const { threads } = yield* store.getAgentAwarenessSnapshot(hidden);
    assert.isTrue(threads[0]?.temporary);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settling deletes a temporary thread with its side chats and subagents", () =>
  Effect.gen(function* () {
    const parent = yield* create("parent");
    const sideChat = yield* addChild("side-chat", parent, { sideChat: true });
    const subagent = yield* addChild("subagent", parent, { relationshipToParent: "subagent" });
    yield* settle(parent);
    for (const threadId of [parent, sideChat, subagent]) {
      assert.isNotNull((yield* readThread(threadId)).deletedAt);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settling waits for a temporary thread's side chat to finish", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parent = yield* create("parent");
    const sideChat = yield* addChild("side-chat", parent, { sideChat: true });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: nextCommandId(),
      threadId: sideChat,
      messageId: MessageId.make("question"),
      text: "Still working on this",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const refused = yield* settle(parent).pipe(Effect.flip);
    assert.include(userFacingDispatchErrorMessage(refused) ?? "", "still working");
    assert.isNull((yield* readThread(parent)).deletedAt);
    assert.isNull((yield* readThread(parent)).settledOverride);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("automatic settling deletes a temporary thread too", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* create("idle");
    yield* orchestrator.dispatch({
      type: "thread.auto-settle",
      commandId: nextCommandId(),
      threadId,
      snapshotAt: (yield* readThread(threadId)).updatedAt,
      settledAt: yield* DateTime.now,
    });
    assert.isNotNull((yield* readThread(threadId)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a kept thread settles like any other, and can be made temporary again", () =>
  Effect.gen(function* () {
    const kept = yield* create("kept");
    yield* setTemporary(kept, false);
    yield* settle(kept);
    const settled = yield* readThread(kept);
    assert.equal(settled.settledOverride, "settled");
    assert.isNull(settled.deletedAt);

    // Settling is what deletes a temporary thread, so a settled one would stay for good.
    yield* setTemporary(kept, true).pipe(Effect.flip);
    yield* unsettle(kept);
    yield* setTemporary(kept, true);
    yield* settle(kept);
    assert.isNotNull((yield* readThread(kept)).deletedAt);

    const ordinary = yield* create("ordinary", { temporary: false });
    yield* setTemporary(ordinary, true).pipe(Effect.flip);
    assert.isUndefined((yield* readThread(ordinary)).temporary);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("only a kept thread may move to a provider without temporary threads", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* create("switching");
    const move = Effect.suspend(() =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: nextCommandId(),
        threadId,
        modelSelection: { instanceId: unsupported, model: "model" },
      }),
    );
    yield* move.pipe(Effect.flip);
    assert.equal((yield* readThread(threadId)).modelSelection.instanceId, byDefault);
    yield* setTemporary(threadId, false);
    yield* move;
    // That provider may hold a copy now, which deleting could not reach.
    yield* setTemporary(threadId, true).pipe(Effect.flip);
    const moved = yield* readThread(threadId);
    assert.isFalse(moved.temporary);
    // It is an ordinary thread there, so nothing refuses to write its title.
    const adapter = yield* (yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2).get(
      unsupported,
    );
    const storage = yield* TemporaryThreadStorage.make;
    assert.isUndefined(yield* TemporaryThreadStorage.directoryIn(storage, adapter, moved));
    yield* TemporaryThreadStorage.directoryIn(storage, adapter, {
      ...moved,
      temporary: true,
    }).pipe(Effect.flip);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("titles a kept thread on another provider only once that provider holds a copy", () => {
  // TextGeneration refuses a provider without temporary threads when it gets a private folder.
  const folders: Array<string | undefined> = [];
  const layer = layerWith(SqlitePersistence.layerMemory, {
    runEffectWorker: false,
    textGeneration: {
      generateThreadTitle: ({ isolatedStorageDir }) =>
        Effect.sync(() => {
          folders.push(isolatedStorageDir);
          return { title: "Generated title" };
        }),
    },
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const titles = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
    const createdAt = "2026-06-20T00:00:00.000Z";
    yield* (yield* ProjectStore.ProjectStoreV2).apply({
      sequence: 0,
      eventId: EventId.make("created:project"),
      aggregateKind: "project",
      aggregateId: ProjectId.make("project"),
      occurredAt: createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: ProjectId.make("project"),
        title: "Project",
        workspaceRoot: "/repo",
        defaultModelSelection: null,
        scripts: [],
        createdAt,
        updatedAt: createdAt,
      },
    });
    const threadId = yield* create("titled");
    const now = yield* DateTime.now;
    const events = yield* EventSink.EventSinkV2;
    yield* events.write({
      events: [
        messageUpdatedEvent(
          "titled:message",
          makeMessage(threadId, MessageId.make("titled:message"), now, {
            role: "user",
            text: "Private question",
            createdBy: "user",
            creationSource: "web",
          }),
        ),
      ],
    });
    const move = (instanceId: ProviderInstanceId) =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: nextCommandId(),
        threadId,
        modelSelection: { instanceId, model: "model" },
      });
    const regenerate = Effect.gen(function* () {
      const requestId = nextCommandId();
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: requestId,
        threadId,
        regenerateTitle: true,
      });
      yield* titles.execute({ threadId, requestId, kind: { type: "regenerate" } });
    });

    yield* setTemporary(threadId, false);
    yield* move(unsupported);
    yield* regenerate;
    assert.isString(folders.at(-1));
    // Nothing ran there, so the thread may still go back to being temporary.
    yield* move(byDefault);
    yield* setTemporary(threadId, true);

    yield* setTemporary(threadId, false);
    yield* move(unsupported);
    yield* events.write({
      events: [
        providerThreadUpdatedEvent(
          "titled:ran",
          makeProviderThread(threadId, ProviderThreadId.make("titled:codex"), now, {
            providerInstanceId: unsupported,
          }),
        ),
      ],
    });
    yield* regenerate;
    assert.lengthOf(folders, 2);
    assert.isUndefined(folders.at(-1));
    yield* move(byDefault);
    yield* setTemporary(threadId, true).pipe(Effect.flip);
  }).pipe(Effect.provide(layer));
});

it.effect("the last thread of a family takes its folder along, and leaves no text behind", () =>
  Effect.gen(function* () {
    retired.length = 0;
    const fileSystem = yield* FileSystem.FileSystem;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const storage = yield* TemporaryThreadStorage.make;
    const parent = yield* create("parent");
    const fork = yield* addChild("fork", parent, {});
    const directory = yield* storage.directoryFor(yield* readThread(parent));
    assert.isDefined(directory);
    assert.equal(yield* storage.directoryFor(yield* readThread(fork)), directory);
    assert.isUndefined(yield* storage.directoryFor({ lineage: (yield* readThread(fork)).lineage }));
    yield* fileSystem.makeDirectory(directory, { recursive: true });

    const sql = yield* SqlClient.SqlClient;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: nextCommandId(),
      threadId: parent,
      messageId: MessageId.make("question"),
      text: "The marker is heliotrope",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const remove = Effect.fn("test.remove")(function* (threadId: ThreadId) {
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: nextCommandId(),
        threadId,
      });
      // The worker is off here; the steps before the purge have run by the time it does.
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
        WHERE effect_type <> 'thread-content.purge'
      `;
      yield* storage.release(threadId, (closing) =>
        Effect.sync(() => retired.push(`closed ${closing}`)),
      );
      yield* maintenance.purgeDeletedThread(threadId);
      yield* storage.finish(threadId);
    });
    yield* storage.release(parent, () => Effect.die("A live thread keeps its session"));
    assert.isTrue(yield* fileSystem.exists(directory), "a live thread keeps its folder");
    yield* remove(parent);
    assert.isTrue(yield* fileSystem.exists(directory), "its fork still uses the folder");
    yield* remove(fork);
    assert.isFalse(yield* fileSystem.exists(directory));
    // Once for each provider that has temporary threads, after the family's sessions are closed.
    assert.deepEqual(retired, [`closed ${directory}`, directory, directory]);

    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
    `;
    const holding = yield* Effect.filter(tables, ({ name }) =>
      sql`SELECT * FROM ${sql(name)}`.pipe(
        Effect.map((rows) => /Private question|heliotrope/.test(JSON.stringify(rows))),
      ),
    );
    assert.deepEqual(holding, []);
    // What it overwrites in the file, no query can show.
    assert.deepEqual(yield* sql`PRAGMA secure_delete`, [{ secure_delete: 1 }]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("a private continuation owns its history and cannot merge back into the planner", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const planner = { instanceId: unsupported, model: "plan" };
    const source = yield* create("planner", { modelSelection: planner });
    const runId = RunId.make("run:plan");
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        runEvent(
          "run:plan",
          "run.created",
          makeRun(source, runId, now, { providerInstanceId: unsupported, modelSelection: planner }),
        ),
      ],
    });
    const fork = ThreadId.make("private-copy");
    const command = {
      type: "thread.fork",
      sourceThreadId: source,
      targetThreadId: fork,
      sourcePoint: { type: "run", runId },
      createdBy: "user",
      creationSource: "web",
    } as const;
    yield* orchestrator
      .dispatch({
        ...command,
        commandId: nextCommandId(),
        temporaryContinuation: { modelSelection: planner },
      })
      .pipe(Effect.flip);
    const modelSelection = { instanceId: byDefault, model: "implement" };
    yield* orchestrator.dispatch({
      ...command,
      commandId: nextCommandId(),
      temporaryContinuation: { modelSelection },
    });
    const copy = yield* readThread(fork);
    assert.isTrue(copy.temporary);
    assert.equal(copy.lineage.rootThreadId, fork);
    assert.deepEqual(copy.modelSelection, modelSelection);
    assert.equal(copy.providerInstanceId, byDefault);
    assert.isUndefined((yield* readThread(source)).temporary);
    const rejection = yield* orchestrator
      .dispatch({
        ...command,
        type: "thread.merge_back",
        sourceThreadId: fork,
        targetThreadId: source,
        commandId: nextCommandId(),
      })
      .pipe(Effect.flip);
    assert.match(String(rejection.cause), /cannot send its context back/);
    yield* settle(fork);
    assert.isNotNull((yield* readThread(fork)).deletedAt);
    assert.isNull((yield* readThread(source)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the worker leaves no text of a settled thread and its fork in the database files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateFolder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-temporary-db-" });
    const databasePath = path.join(stateFolder, "state.sqlite");
    const textOnDisk = Effect.gen(function* () {
      let found = "";
      for (const file of yield* fileSystem.readDirectory(stateFolder)) {
        const bytes = yield* fileSystem.readFile(path.join(stateFolder, file));
        found += Buffer.from(bytes).toString("latin1");
      }
      return /Private question|heliotrope/.test(found);
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const source = yield* create("source");
      const runId = RunId.make("run:source");
      const now = yield* DateTime.now;
      const events = yield* EventSink.EventSinkV2;
      yield* events.write({
        events: [
          runEvent(
            "run:source",
            "run.created",
            makeRun(source, runId, now, {
              providerInstanceId: byDefault,
              modelSelection: { instanceId: byDefault, model: "model" },
            }),
          ),
          messageUpdatedEvent(
            "message:source",
            makeMessage(source, MessageId.make("message:run:source"), now, {
              runId,
              role: "user",
              text: "Tell me about heliotrope",
            }),
          ),
        ],
      });
      const fork = ThreadId.make("fork");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: nextCommandId(),
        sourceThreadId: source,
        targetThreadId: fork,
        sourcePoint: { type: "run", runId },
        title: "The heliotrope fork",
        createdBy: "user",
        creationSource: "web",
      });
      assert.isTrue((yield* readThread(fork)).temporary);
      assert.equal((yield* readThread(fork)).group?.name, "Thread group");
      assert.isTrue(yield* textOnDisk);
      yield* settle(source);
      yield* settle(fork);
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.isFalse(yield* textOnDisk);
    }).pipe(
      Effect.provide(
        layerWith(
          SqlitePersistence.layerFromPath(databasePath).pipe(
            Layer.provide(NodeServices.layer),
            Layer.orDie,
          ),
          { threadGroupsEnabled: true, runEffectWorker: false },
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("start-up removes only the folders no thread uses", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const storage = yield* TemporaryThreadStorage.make;
    const live = (yield* storage.directoryFor(yield* readThread(yield* create("live"))))!;
    const leftover = path.join(path.dirname(live), "0123456789abcdef0123456789abcdef");
    yield* fileSystem.makeDirectory(live, { recursive: true });
    yield* fileSystem.makeDirectory(leftover, { recursive: true });
    yield* storage.sweep;
    assert.isTrue(yield* fileSystem.exists(live));
    assert.isFalse(yield* fileSystem.exists(leftover));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
