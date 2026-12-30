import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { CodexCloudSettings } from "@t3tools/contracts/settings";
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
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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

import {
  codexCloudCapabilities,
  codexCloudSelectionTransition,
  selectionChangeMessage,
} from "./CodexCloudAdapterSupport.ts";

const isCloudThreadId = Schema.is(CloudThreadId);
const isCloudStreamDisconnectError = (message: string | undefined) =>
  message !== undefined &&
  /app-server stream disconnected|cloud stream ended|app-server disconnected before turn completion/iu.test(
    message,
  );
const cloudStreamDisconnectReason = (
  cloudThreadId: string | null | undefined,
  requestedInput: boolean,
) => {
  const target = cloudThreadId ? `thread ${cloudThreadId}` : "the conversation";
  return requestedInput
    ? `Disconnected after Codex Cloud requested input. Check ${target} in ChatGPT for a pending request. Do not resend the prompt.`
    : `Disconnected from Codex Cloud. The remote turn may still be running. Check ${target} in ChatGPT before starting another turn. Sending a message cannot reconnect.`;
};
const activeTurnMessage =
  "Codex Cloud is still running the previous turn. This message was not sent. Cloud does not support steering. Check the conversation in ChatGPT and wait for completion.";
const turnFailure = (message: string) =>
  makeProviderFailure({
    message,
    class: /waiting for approval or user input|sign in with ChatGPT/iu.test(message)
      ? "permission_error"
      : /usage limit|rate limit|too many requests|\b429\b/iu.test(message)
        ? "usage_limit"
        : "provider_error",
  });

export const createCodexCloudAdapter = Effect.fn("CodexCloudAdapter.create")(function* (input: {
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
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const providerCapabilities = codexCloudCapabilities(platform !== "win32");
  const protocolError = (detail: string) =>
    new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail });
  const setupError = (detail: string) =>
    new ProviderSetupError({
      instanceId,
      operation: "session",
      detail,
    });

  return ProviderAdapter.ProviderAdapter.of({
    driver,
    instanceId,
    getCapabilities: Effect.fn("CodexCloudAdapter.getCapabilities")(() =>
      Effect.succeed(providerCapabilities),
    ),
    planSelectionTransition: codexCloudSelectionTransition(config),
    openSession: Effect.fn("CodexCloudAdapter.openSession")(function* (session) {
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
        Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>(),
        Queue.shutdown,
      );
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) => Queue.offer(queue, event);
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
      const startTurn = Effect.fn("CodexCloudAdapter.startTurn")(function* (
        input: ProviderAdapter.ProviderAdapterTurnInput,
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
        // The companion is a standalone codex-exec built with attachment recovery.
        // It takes the same flags as the exec subcommand and uses the same host guard.
        const companion = environment.T3CODE_CODEX_CLOUD_EXEC?.trim();
        if (companion && !path.isAbsolute(companion)) {
          return yield* refuse("T3CODE_CODEX_CLOUD_EXEC must be an absolute path");
        }
        const args = [
          ...(companion ? [] : ["exec"]),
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
        const launch = codexCloudCommand(companion || binaryPath, environment);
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
          let lastEventAt = startedAt;
          let recovering = false;
          let hadLoss = false;
          let transport = "unknown";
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
                  const eventAt = yield* DateTime.now;
                  if (event.type === "cloud.connection") {
                    if (!sawThread || !control.started || complete || failed !== undefined) {
                      malformed = true;
                      return;
                    }
                    hadLoss = true;
                    recovering = event.state === "reconnecting" || event.state === "lost";
                    if (event.cause !== "history") transport = event.cause;
                    yield* Effect.logInfo("codex-cloud.stream", {
                      providerTurnId: id,
                      state: event.state,
                      cause: transport,
                      sinceLastEventMs:
                        DateTime.toEpochMillis(eventAt) - DateTime.toEpochMillis(lastEventAt),
                    });
                    const message = {
                      reconnecting:
                        event.cause === "refresh"
                          ? "Retrieving the completed Codex Cloud reply…"
                          : "Disconnected from Codex Cloud. The remote turn may still be running. Reconnecting…",
                      connected: "Reconnected to the running Codex Cloud turn.",
                      recovered: "Recovered the Codex Cloud turn from history.",
                      lost: "Could not restore the Codex Cloud connection. The turn may still be running remotely.",
                    }[event.state];
                    event = {
                      type: event.state === "reconnecting" ? "item.started" : "item.completed",
                      item: { type: "error", id: "t3-cloud-connection", message },
                    };
                  }
                  lastEventAt = eventAt;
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
            !recovering &&
            !complete &&
            failed === undefined &&
            (cliError === undefined || isCloudStreamDisconnectError(cliError)) &&
            (exitCode === 1 || exitCode === 0);
          // Sleep or network drops end the exec --cloud stream while the remote turn may keep running.
          const streamDisconnected =
            !control.stopping &&
            !recovering &&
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

          if (streamDisconnected || recovering) {
            const endedAt = yield* DateTime.now;
            yield* Effect.logWarning("codex-cloud.disconnected", {
              providerTurnId: id,
              exitCode,
              transport,
              requestedInput,
              source:
                cliError !== undefined ? "stderr" : streamError !== undefined ? "jsonl" : "eof",
              elapsedMs: DateTime.toEpochMillis(endedAt) - DateTime.toEpochMillis(startedAt),
              sinceLastEventMs:
                DateTime.toEpochMillis(endedAt) - DateTime.toEpochMillis(lastEventAt),
            });
          }
          const success =
            !recovering &&
            complete !== undefined &&
            sawThread &&
            !malformed &&
            failed === undefined &&
            exitCode === 0;
          const completedAt = yield* DateTime.now;
          const status = success ? "completed" : userInterrupted ? "interrupted" : "failed";
          // Exec reports the Cloud thread's cumulative usage, without a baseline on resume.
          const usage = nativeId == null && !hadLoss ? complete?.usage : undefined;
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
              streamDisconnected || recovering
                ? cloudStreamDisconnectReason(thread.nativeThreadRef?.nativeId, requestedInput)
                : cliError?.includes("remote thread already has an active turn")
                  ? activeTurnMessage
                  : failed ||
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
        ensureThread: Effect.fn("CodexCloudAdapter.ensureThread")(function* (input) {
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
        interruptTurn: Effect.fn("CodexCloudAdapter.interruptTurn")(function* ({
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
      } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
    }),
  });
});
