import {
  type CodexCloudSettings,
  ProviderSetupError,
  ProviderThreadId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ProviderInstallationGate } from "../../provider/ProviderInstallationGate.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import {
  CODEX_CLOUD_DEFAULT_MODEL,
  CODEX_CLOUD_DRIVER as driver,
  codexCloudCommand,
  codexCloudEnvironment,
} from "../../provider/CodexCloudProvider.ts";
import { codexCloudPrompt } from "./codexCloudPrompt.ts";
import { CloudThreadId, decodeCodexCloudLine, projectCodexCloudItem } from "./codexCloudJsonl.ts";

const capabilities = (supportsInterrupt: boolean): OrchestrationV2ProviderCapabilities => ({
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: false,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "weak",
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "none",
    nativeItemIds: "weak",
    nativeRequestIds: "none",
  },
  runtimePolicy: { enforcement: "client-boundary" },
});

const selectionChangeMessage = "Start a new thread to change the Codex Cloud model or environment.";
const isCloudThreadId = Schema.is(CloudThreadId);
const isCloudStreamDisconnectError = (message: string | undefined) =>
  message !== undefined && /app-server stream disconnected|cloud stream ended/iu.test(message);
const cloudStreamDisconnectReason = (
  cloudThreadId: string | null | undefined,
  requestedInput: boolean,
) => {
  if (requestedInput && cloudThreadId) {
    return `Disconnected after Codex Cloud requested input. Check thread ${cloudThreadId} in ChatGPT for a pending request before retrying. T3 Code cannot retrieve missed output.`;
  }
  return cloudThreadId
    ? `Disconnected from Codex Cloud while running. Thread ${cloudThreadId} may still finish in Codex Cloud, though T3 Code cannot fetch missed output. Check Codex Cloud or send a follow-up to resume.`
    : "Disconnected from Codex Cloud while running. The turn may still finish in Codex Cloud, though T3 Code cannot fetch missed output.";
};
const turnFailure = (message: string) =>
  makeProviderFailure({
    message,
    class: /waiting for approval or user input|sign in with ChatGPT/iu.test(message)
      ? "permission_error"
      : /usage limit|rate limit|too many requests|\b429\b/iu.test(message)
        ? "usage_limit"
        : "provider_error",
  });

export const createCodexCloudAdapterV2 = Effect.fn("CodexCloudAdapterV2.create")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly config: CodexCloudSettings;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly snapshot: Pick<ManagedServerProvider, "getSnapshot" | "refresh">;
}) {
  const { instanceId, config, binaryPath, environment, snapshot } = input;
  const installationGate = yield* ProviderInstallationGate;
  const { derive: ids } = yield* IdAllocator.IdAllocatorV2;
  const { attachmentsDir, cwd: serverCwd } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const providerCapabilities = capabilities(platform !== "win32");
  const protocolError = (detail: string) =>
    new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail });
  const setupError = (detail: string) =>
    new ProviderSetupError({
      instanceId,
      operation: "session",
      detail,
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    driver,
    instanceId,
    getCapabilities: Effect.fn("CodexCloudAdapterV2.getCapabilities")(() =>
      Effect.succeed(providerCapabilities),
    ),
    planSelectionTransition: Effect.fn("CodexCloudAdapterV2.planSelectionTransition")(
      ({ current, target }) =>
        Effect.succeed(
          current.model === target.model &&
            codexCloudEnvironment(config, current) === codexCloudEnvironment(config, target)
            ? { type: "apply_on_next_turn" }
            : {
                type: "reject",
                reason: selectionChangeMessage,
              },
        ),
    ),
    openSession: Effect.fn("CodexCloudAdapterV2.openSession")(function* (session) {
      let health = yield* snapshot.getSnapshot;
      if (health.status !== "ready" && health.enabled) health = yield* snapshot.refresh;
      if (health.status !== "ready" || !health.enabled) {
        return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver,
          providerSessionId: session.providerSessionId,
          ...(health.auth.status === "unauthenticated" ? { requiresSignIn: true } : {}),
          cause: setupError(health.message ?? "Enable and sign in to the Codex Cloud provider"),
        });
      }

      const scope = yield* Scope.Scope;
      const now = yield* DateTime.now;
      const queue = yield* Effect.acquireRelease(
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>(),
        Queue.shutdown,
      );
      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) => Queue.offer(queue, event);
      type ActiveTurn = {
        readonly id: OrchestrationV2ProviderTurn["id"];
        readonly providerThreadId: ProviderThreadId;
        child?: ChildProcessSpawner.ChildProcessHandle;
        started: boolean;
        stopping: boolean;
      };
      let active: ActiveTurn | undefined;

      const attachThread = (thread: OrchestrationV2ProviderThread) => ({
        ...thread,
        status: "idle" as const,
        providerSessionId: session.providerSessionId,
      });
      const startTurn = Effect.fn("CodexCloudAdapterV2.startTurn")(function* (
        input: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const refuse = (detail: string) =>
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
            refusedBeforePrompt: true,
            cause: setupError(detail),
          });
        const policy = input.runtimePolicy;
        // The Cloud CLI cannot apply a T3 sandbox or approval policy to the remote worker.
        if (
          policy.runtimeMode !== "full-access" ||
          (policy.maxRuntimeMode !== undefined && policy.maxRuntimeMode !== "full-access") ||
          policy.approvalPolicy !== undefined ||
          policy.sandboxPolicy !== undefined
        ) {
          return yield* refuse("Codex Cloud requires a thread that permits Full access");
        }
        if (policy.interactionMode !== "default") {
          return yield* refuse("Switch the thread out of Plan mode to use Codex Cloud");
        }
        const cwd = policy.cwd;
        if (cwd === null)
          return yield* refuse("Choose a project folder for this Codex Cloud thread");
        let thread = input.providerThread;
        const nativeId = thread.nativeThreadRef?.nativeId;
        if (nativeId != null && !isCloudThreadId(nativeId)) {
          return yield* refuse("The saved Codex Cloud thread ID is invalid");
        }
        const envId = codexCloudEnvironment(config, input.modelSelection);
        if (nativeId == null && envId === null) {
          return yield* refuse("Choose a Cloud environment configured for this provider instance");
        }
        const model = input.modelSelection.model;
        const pinned = nativeId == null ? undefined : thread.nativeMetadata?.modelSelection;
        if (
          nativeId != null &&
          pinned &&
          (pinned.model !== model ||
            (envId !== null && envId !== codexCloudEnvironment(config, pinned)))
        ) {
          return yield* refuse(selectionChangeMessage);
        }
        const args = [
          "exec",
          "--cloud",
          ...(nativeId == null
            ? [
                ...(envId ? [`--env=${envId}`] : []),
                ...(model === CODEX_CLOUD_DEFAULT_MODEL ? [] : [`--model=${model}`]),
              ]
            : ["resume", nativeId]),
          "--json",
        ];
        for (const attachment of input.message.attachments) {
          if (attachment.type !== "image") {
            return yield* refuse("Codex Cloud supports image attachments only");
          }
          const path = resolveAttachmentPath({ attachmentsDir, attachment });
          if (path === null || !(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
            return yield* refuse("The image attachment is missing or unreadable");
          }
          args.push("-i", path);
        }
        // Codex rejects empty stdin even with images. An explicit empty prompt supports image-only turns.
        const text = input.message.text.trim().length > 0 ? input.message.text : "";
        const prompt =
          nativeId == null
            ? yield* codexCloudPrompt(cwd, text).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              )
            : text;
        args.push("--", prompt ? "-" : "");
        const launch = codexCloudCommand(binaryPath, environment);
        const command = yield* resolveSpawnCommand(
          launch.binaryPath,
          [...launch.prefixArgs, ...args],
          { env: environment },
        );
        const id = ids.providerTurn({ driver, nativeTurnId: input.attemptId });
        const control: ActiveTurn = {
          id,
          providerThreadId: thread.id,
          started: false,
          stopping: false,
        };
        if (active !== undefined) {
          return yield* refuse("This Codex Cloud thread already has a running turn");
        }
        active = control;

        const run = Effect.gen(function* () {
          const startedAt = yield* DateTime.now;
          let turn: OrchestrationV2ProviderTurn = {
            id,
            providerThreadId: thread.id,
            nodeId: input.rootNodeId,
            runAttemptId: input.attemptId,
            nativeTurnRef: null,
            ordinal: input.providerTurnOrdinal,
            status: "pending",
            startedAt: null,
            completedAt: null,
          };
          const items = new Map<
            string,
            {
              ordinal: number;
              startedAt: DateTime.Utc;
              open: ReturnType<typeof projectCodexCloudItem>;
            }
          >();
          let sawThread = false;
          let malformed = false;
          let requestedInput = false;
          let streamError: string | undefined;
          let failed: string | undefined;
          let complete:
            | Extract<
                ReturnType<typeof decodeCodexCloudLine>,
                {
                  type: "turn.completed";
                }
              >
            | undefined;
          const result = yield* Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make(command.command, command.args, {
                cwd,
                env: environment,
                shell: command.shell,
                stdin: Stream.make(prompt).pipe(Stream.encodeText),
                killSignal: "SIGINT",
                forceKillAfter: "5 seconds",
              }),
            );
            control.child = child;
            const stdout = child.stdout.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.filter((line) => line.trim().length > 0),
              Stream.runForEach(
                Effect.fnUntraced(function* (line) {
                  let event = decodeCodexCloudLine(line);
                  if (event === null) {
                    malformed = true;
                    return;
                  }
                  if (event === undefined) return;
                  switch (event.type) {
                    case "thread.started": {
                      if (sawThread || (nativeId != null && event.thread_id !== nativeId)) {
                        malformed = true;
                        return;
                      }
                      sawThread = true;
                      thread = {
                        ...thread,
                        nativeThreadRef: { driver, nativeId: event.thread_id, strength: "strong" },
                        nativeMetadata: {
                          ...thread.nativeMetadata,
                          modelSelection: pinned ?? input.modelSelection,
                        },
                        updatedAt: yield* DateTime.now,
                      };
                      yield* emit({
                        type: "provider_thread.updated",
                        driver,
                        providerThread: thread,
                      });
                      break;
                    }
                    case "turn.started": {
                      if (!sawThread || control.started) {
                        malformed = true;
                        return;
                      }
                      control.started = true;
                      const now = yield* DateTime.now;
                      thread = {
                        ...thread,
                        status: "active",
                        firstRunOrdinal: thread.firstRunOrdinal ?? input.runOrdinal,
                        lastRunOrdinal: input.runOrdinal,
                        updatedAt: now,
                      };
                      turn = {
                        ...turn,
                        status: "running",
                        startedAt: now,
                        ...(thread.nativeThreadRef
                          ? { nativeThreadRef: thread.nativeThreadRef }
                          : {}),
                      };
                      yield* emit({
                        type: "provider_thread.updated",
                        driver,
                        providerThread: thread,
                      });
                      yield* emit({ type: "provider_turn.updated", driver, providerTurn: turn });
                      break;
                    }
                    case "turn.completed":
                      complete = event;
                      break;
                    case "turn.failed":
                      failed = event.error.message;
                      break;
                    case "error":
                      streamError = event.message;
                      break;
                    default: {
                      if (!control.started) return;
                      const now = yield* DateTime.now;
                      // The CLI replaces every Cloud server request with the same warning.
                      if (
                        event.item.type === "error" &&
                        event.item.message ===
                          "This cloud turn requested an unsupported interaction. Open it in another client to continue."
                      ) {
                        requestedInput = true;
                        event = {
                          ...event,
                          item: {
                            ...event.item,
                            message:
                              "Codex Cloud needs input that T3 Code can’t show, such as an app sign-in or approval. Open this conversation in ChatGPT to review the request.",
                          },
                        };
                      }
                      const entry = items.get(event.item.id) ?? {
                        ordinal: items.size + 1,
                        startedAt: now,
                      };
                      const { ordinal, startedAt } = entry;
                      const updates = projectCodexCloudItem({
                        event,
                        turn: input,
                        providerTurnId: id,
                        ids,
                        ordinal,
                        startedAt,
                        now,
                      });
                      items.set(event.item.id, {
                        ordinal,
                        startedAt,
                        open: event.type === "item.completed" ? [] : updates,
                      });
                      for (const update of updates) yield* emit(update);
                    }
                  }
                }),
              ),
            );
            const [, stderr, exit] = yield* Effect.all(
              [
                stdout,
                collectUint8StreamText({ stream: child.stderr, maxBytes: 16_384 }),
                child.exitStatus,
              ],
              { concurrency: "unbounded" },
            );
            return { stderr: stderr.text, exit };
          }).pipe(Effect.scoped, (run) => installationGate.execute(instanceId, run), Effect.result);

          const exitCode =
            result._tag === "Success" && result.success.exit._tag === "Exited"
              ? Number(result.success.exit.code)
              : undefined;
          const stderr = result._tag === "Success" ? result.success.stderr : "";
          const cliError = /^Error:\s*(.+)$/mu.exec(stderr)?.[1];
          // An interrupted Cloud turn exits with code 1 and has no JSONL terminal event.
          const userInterrupted =
            control.stopping &&
            !complete &&
            failed === undefined &&
            (cliError === undefined || isCloudStreamDisconnectError(cliError)) &&
            (exitCode === 1 || exitCode === 0);
          // Sleep or network drops end the exec --cloud stream while the remote turn may keep running.
          const streamDisconnected =
            !control.stopping &&
            !complete &&
            sawThread &&
            control.started &&
            !malformed &&
            failed === undefined &&
            result._tag === "Success" &&
            (isCloudStreamDisconnectError(cliError) ||
              (cliError === undefined &&
                (isCloudStreamDisconnectError(streamError) ||
                  (streamError === undefined && exitCode === 0))));
          const interrupted = userInterrupted || streamDisconnected;
          const success =
            complete !== undefined &&
            sawThread &&
            !malformed &&
            failed === undefined &&
            exitCode === 0;
          const completedAt = yield* DateTime.now;
          const status = success ? "completed" : interrupted ? "interrupted" : "failed";
          // Exec reports the Cloud thread's cumulative usage, without a baseline on resume.
          const usage = nativeId == null ? complete?.usage : undefined;
          turn = {
            ...turn,
            status,
            startedAt: turn.startedAt ?? startedAt,
            completedAt,
            ...(usage
              ? {
                  turnTokenUsage: {
                    usageStatus: "complete",
                    usageScope: "main_agent",
                    inputTokens: usage.input_tokens,
                    cachedInputTokens: usage.cached_input_tokens,
                    ...(usage.cache_write_input_tokens === undefined
                      ? {}
                      : {
                          cacheCreationTokens: usage.cache_write_input_tokens,
                        }),
                    outputTokens: usage.output_tokens,
                    reasoningTokens: usage.reasoning_output_tokens,
                    hasSubagents: false,
                  },
                }
              : {}),
          };
          for (const item of items.values()) {
            for (const event of item.open) {
              if (event.type === "message.updated") {
                yield* emit({
                  ...event,
                  message: {
                    ...event.message,
                    streaming: false,
                    updatedAt: completedAt,
                  },
                });
              } else {
                const turnItem = event.turnItem;
                yield* emit({
                  ...event,
                  turnItem: {
                    ...turnItem,
                    status: "interrupted",
                    ...("streaming" in turnItem ? { streaming: false } : {}),
                    completedAt,
                    updatedAt: completedAt,
                  },
                });
              }
            }
          }
          active = undefined;
          yield* emit({
            type: "provider_thread.updated",
            driver,
            providerThread: {
              ...thread,
              status: "idle",
              updatedAt: completedAt,
            },
          });
          yield* emit({ type: "provider_turn.updated", driver, providerTurn: turn });
          const terminal = {
            type: "turn.terminal",
            driver,
            providerThreadId: thread.id,
            providerTurnId: id,
            runOrdinal: input.runOrdinal,
            threadDisposition: "reusable",
          } as const;
          if (status === "failed") {
            const diagnostic =
              failed ||
              cliError ||
              streamError ||
              (malformed
                ? "Codex Cloud emitted malformed JSONL. Check the configured CLI version."
                : result._tag === "Failure"
                  ? "Could not run or read the Codex Cloud CLI. Check the binary path and working directory."
                  : exitCode === 0
                    ? "Codex Cloud disconnected before reporting a terminal turn."
                    : `Codex Cloud exited ${exitCode === undefined ? "after a signal" : `with code ${exitCode}`}. Check the thread in Codex Cloud before retrying.`);
            yield* emit({
              ...terminal,
              status,
              failure: turnFailure(diagnostic),
              failureItemOrdinal: items.size + 1,
            });
          } else {
            yield* emit({
              ...terminal,
              status,
              failure: null,
              ...(streamDisconnected
                ? {
                    reason: cloudStreamDisconnectReason(
                      thread.nativeThreadRef?.nativeId,
                      requestedInput,
                    ),
                  }
                : {}),
            });
          }
        });
        yield* Effect.forkIn(run, scope, { startImmediately: true });
      });

      return {
        driver,
        instanceId,
        providerSessionId: session.providerSessionId,
        canResumeAfterRestart: true,
        providerSession: {
          id: session.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          cwd: session.runtimePolicy.cwd ?? serverCwd,
          model: session.modelSelection.model,
          status: "ready",
          capabilities: providerCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(queue),
        ensureThread: Effect.fn("CodexCloudAdapterV2.ensureThread")(function* (input) {
          const existing = input.existingProviderThread;
          const { threadId } = input;
          const now = yield* DateTime.now;
          return attachThread({
            ...(existing ?? {
              id: ProviderThreadId.make(`codex-cloud:${instanceId}:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: session.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
            }),
            ...(input.forceNewNativeThread
              ? { nativeThreadRef: null, nativeConversationHeadRef: null }
              : {}),
            updatedAt: now,
          });
        }),
        resumeThread: ({ providerThread }) => Effect.succeed(attachThread(providerThread)),
        startTurn,
        steerTurn: ({ providerThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver,
              providerThreadId: providerThread.id,
            }),
          ),
        interruptTurn: Effect.fn("CodexCloudAdapterV2.interruptTurn")(function* ({
          providerThread,
          providerTurnId,
        }) {
          const control = active;
          if (
            control?.id !== providerTurnId ||
            control.providerThreadId !== providerThread.id ||
            control.stopping
          )
            return;
          const child = control.child;
          if (
            !providerCapabilities.turns.supportsInterrupt ||
            !control.started ||
            child === undefined
          ) {
            return yield* protocolError("Codex Cloud cannot interrupt this turn yet");
          }
          control.stopping = true;
          yield* child.kill({ killSignal: "SIGINT" }).pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver,
                  providerThreadId: providerThread.id,
                  providerTurnId,
                  cause,
                }),
            ),
            Effect.flatMap((result) =>
              result._tag === "Some"
                ? Effect.void
                : new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                    driver,
                    providerThreadId: providerThread.id,
                    providerTurnId,
                    timeoutMs: 10_000,
                  }),
            ),
          );
        }),
        respondToRuntimeRequest: () =>
          Effect.fail(protocolError("Continue this approval in an interactive Codex Cloud client")),
        readThreadSnapshot: () =>
          Effect.fail(protocolError("Codex Cloud history is unavailable through exec")),
        rollbackThread: () =>
          Effect.fail(protocolError("Codex Cloud does not support rolling back a conversation")),
        forkThread: () =>
          Effect.fail(protocolError("Codex Cloud does not support forking a conversation")),
      } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
    }),
  });
});
