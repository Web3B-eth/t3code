import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { CodexCloudSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import { ServerConfig } from "../../config.ts";
import {
  checkCodexCloudProviderStatus,
  CODEX_CLOUD_DRIVER,
  codexCloudModels,
  discoverCodexCloudModels,
  readCodexModelsCache,
} from "../../provider/CodexCloudProvider.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { materializeFixtureInput } from "../../../testkit/fixtures/shared.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStep,
} from "../../../testkit/OrchestratorScenario.ts";
import {
  layerWithRegistry,
  makeReplayServerConfig,
} from "../../../testkit/ProviderReplayHarness.ts";
import { codexCloudPrompt } from "./codexCloudPrompt.ts";
import { createCodexCloudAdapter } from "./CodexCloudAdapter.ts";

const UUID = "12345678-1234-1234-1234-123456789abc";
const instanceId = ProviderInstanceId.make("cloudFixture");
const driver = CODEX_CLOUD_DRIVER;

const cli = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.T3CODE_CODEX_CLOUD_LAUNCHER && !process.env.TEST_GUARDED) process.exit(45);
const version = process.env.TEST_CODEX_VERSION ?? "0.176.0-alpha.1";
if (args[0] === "--version") {
  console.log("codex-cli " + version);
  return;
}
if (args[1] === "--help") {
  console.log(version === "0.173.0" ? "codex exec [OPTIONS]" : "      --cloud\n      --env <ENV_ID>");
  return;
}
if (args[0] === "login") {
  console.error("Logged in using " + (process.env.TEST_CODEX_AUTH ?? "ChatGPT"));
  return;
}

if (args[0] === "app-server") {
  const codexHome = process.env.CODEX_HOME;
  const cache = require("node:path").join(codexHome, "models_cache.json");
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    if (method === "initialize") {
      const result = { codexHome, platformFamily: "unix", platformOs: "linux", userAgent: "codex/test" };
      console.log(JSON.stringify({ id, result }));
      return;
    }
    if (method !== "model/list") process.exit(46);
    const { models } = JSON.parse(fs.readFileSync(cache, "utf8"));
    const data = models.map(({ slug }) => ({
      id: slug, model: slug, displayName: "Live " + slug, hidden: false, isDefault: false,
      description: "", defaultReasoningEffort: "high", supportedReasoningEfforts: [],
    }));
    console.log(JSON.stringify({ id, result: { data } }));
    if (models[0].slug === "old-model") fs.writeFileSync(cache, JSON.stringify({ fetched_at: new Date().toISOString(), models: [{ slug: "new-model" }] }));
  });
  return;
}
const input = fs.readFileSync(0, "utf8");
const prompt = input.replace(/^<t3_cloud_context>[\s\S]*?<\/t3_cloud_context>\n\n/u, "");
fs.appendFileSync(process.env.TEST_CODEX_INVOCATIONS, JSON.stringify({ args, prompt: input, cwd: process.cwd() }) + "\n");
const emit = (event) => console.log(JSON.stringify(event));
if (prompt === "active") {
  console.error("Error: remote thread already has an active turn");
  process.exitCode = 1;
  return;
}
if (prompt === "disconnect-before-start") {
  console.error("Error: app-server stream disconnected: Cloud stream ended. Reopen the conversation to reconnect.");
  process.exitCode = 1;
  return;
}
emit({ type: "thread.started", thread_id: "${UUID}" });
emit({ type: "turn.started" });
const command = { id: "item_0", type: "command_execution", command: "pwd", aggregated_output: "", exit_code: null };
emit({ type: "item.started", item: { ...command, status: "in_progress" } });
if (prompt === "invalid-diagnostic") {
  emit({ type: "cloud.connection", state: "lost", cause: "untrusted diagnostic detail" });
  return;
}
if (prompt === "recovery") {
  for (const state of ["reconnecting", "connected", "recovered"]) {
    emit({ type: "cloud.connection", state, cause: "grpc-14" });
  }
}
if (prompt === "interaction-disconnect") {
  emit({ type: "item.completed", item: { id: "item_1", type: "error", message: "This cloud turn requested an unsupported interaction. Open it in another client to continue." } });
}
if (prompt === "disconnect" || prompt === "interaction-disconnect") {
  console.error("Error: app-server stream disconnected: Cloud stream ended. Reopen the conversation to reconnect.");
  process.exitCode = 1;
  return;
}
if (prompt === "disconnect-eof") {
  return;
}
if (prompt === "interrupt") {
  const keepAlive = setInterval(() => {}, 2147483647);
  process.on("SIGINT", () => {
    fs.appendFileSync(process.env.TEST_CODEX_INVOCATIONS, JSON.stringify({ signal: "SIGINT" }) + "\n");
    clearInterval(keepAlive);
    process.exitCode = 1;
  });
  emit({ type: "item.completed", item: { id: "item_1", type: "reasoning", text: "Ready to stop" } });
  return;
}
if (prompt === "approval") {
  console.error("Error: Cloud thread ${UUID} is waiting for approval or user input. Open it in an interactive client to continue.");
  process.exitCode = 1;
  return;
}
if (prompt === "failure") {
  emit({ type: "error", message: "First error" });
  emit({ type: "turn.failed", error: { message: "Usage limit reached" } });
  process.exitCode = 1;
  return;
}
if (prompt === "malformed") {
  console.log("{invalid JSONL");
  return;
}

emit({ type: "item.updated", item: { ...command, aggregated_output: "/cloud", status: "in_progress" } });
emit({ type: "item.completed", item: { ...command, aggregated_output: "/cloud/workspace", exit_code: 0, status: "completed" } });
emit({ type: "item.completed", item: { id: "item_1", type: "reasoning", text: "Cloud reasoning" } });
emit({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Reply to " + prompt } });
emit({ type: "turn.completed", usage: {
  input_tokens: 21, output_tokens: 12, cached_input_tokens: 9, reasoning_output_tokens: 4,
} });
`;

const decodeInvocations = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        args: Schema.Array(Schema.String),
        prompt: Schema.String,
        cwd: Schema.String,
      }),
      Schema.Struct({ signal: Schema.String }),
    ]),
  ),
);

const fixture = Effect.fn("test.makeCodexCloudCli")(function* (guarded = false) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-cloud-test-" });
  const binaryPath = path.join(dir, "codex");
  const invocationsPath = path.join(dir, "invocations.jsonl");
  yield* fs.writeFileString(binaryPath, cli, { mode: 0o755 });
  const environment: NodeJS.ProcessEnv = { ...env, TEST_CODEX_INVOCATIONS: invocationsPath };
  if (guarded) {
    const launcher = path.join(dir, "credential guard");
    yield* fs.writeFileString(launcher, '#!/bin/sh\nexport TEST_GUARDED=1\nexec "$@"\n', {
      mode: 0o755,
    });
    environment.T3CODE_CODEX_CLOUD_LAUNCHER = launcher;
  }
  return {
    binaryPath,
    env: environment,
    invocations: fs.readFileString(invocationsPath).pipe(
      Effect.map((text) =>
        text
          .trim()
          .split("\n")
          .map((line) => decodeInvocations(line)),
      ),
    ),
  };
});

const runScenario = Effect.fn("test.runCodexCloudScenario")(function* (input: {
  readonly name: string;
  readonly steps: Parameters<typeof materializeFixtureInput>[0]["fixtureInput"]["steps"];
  readonly config?: CodexCloudSettings;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly runtimeMode?: "approval-required";
  readonly closeWhileRunning?: true;
  readonly guarded?: true;
  readonly companion?: true;
}) {
  const { name, steps, config = {}, options, runtimeMode } = input;
  const cli = yield* fixture(input.guarded);
  if (input.companion) cli.env.T3CODE_CODEX_CLOUD_EXEC = cli.binaryPath;
  else delete cli.env.T3CODE_CODEX_CLOUD_EXEC;
  const modelSelection = { instanceId, model: "fixture-model", ...(options ? { options } : {}) };
  const materialized = yield* materializeFixtureInput({
    scenario: name,
    fixtureInput: { steps, ...(runtimeMode ? { runtimeMode } : {}) },
    driver,
    modelSelection,
  });
  const serverConfig = yield* makeReplayServerConfig(name);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const step of steps) {
    if (step.type !== "message") continue;
    for (const attachment of step.attachments ?? []) {
      yield* fs.writeFile(path.join(serverConfig.attachmentsDir, `${attachment.id}.png`), pixel);
    }
  }
  const registry = ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const status = yield* checkCodexCloudProviderStatus(cli.binaryPath, cli.env);
      const provider = {
        ...buildServerProvider({
          presentation: { displayName: "Codex Cloud" },
          enabled: true,
          checkedAt: "2026-12-04T00:00:00.000Z",
          models: codexCloudModels(config, undefined),
          probe: status,
        }),
        driver,
        instanceId,
      };
      const adapter = yield* createCodexCloudAdapter({
        instanceId,
        binaryPath: cli.binaryPath,
        environment: cli.env,
        config,
        snapshot: {
          getSnapshot: Effect.succeed(provider),
          refresh: Effect.succeed(provider),
        },
      });
      return [adapter];
    }).pipe(
      Effect.provideService(ServerConfig, serverConfig),
      Effect.provide(Layer.mergeAll(services, ProviderInstallationGate.layer)),
    ),
  );
  const threadId = materialized.projectionThreadIds[0]!;
  const scenarioSteps: OrchestratorV2ScenarioStep[] = materialized.steps.filter(
    (step) =>
      step.type !== "advance_clock" &&
      (!input.closeWhileRunning || step.type !== "await_thread_idle"),
  );
  if (input.closeWhileRunning) {
    const { derive } = yield* IdAllocator.IdAllocatorV2;
    scenarioSteps.push({
      type: "await_run_turn_item",
      threadId,
      runId: derive.run({ threadId, ordinal: 1 }),
      itemType: "reasoning",
    });
  }
  const result = yield* runOrchestratorV2Scenario({
    ...materialized,
    name,
    steps: scenarioSteps,
  }).pipe(Effect.provide(layerWithRegistry({ name }, registry)));
  return {
    projection: result.projections.get(threadId)!,
    invocations: cli.invocations,
  };
});

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP0sAAAAASUVORK5CYII=",
  "base64",
);
const image: ChatImageAttachment = {
  type: "image",
  id: "cloud-fixture-image",
  mimeType: "image/png",
  name: "pixel.png",
  sizeBytes: pixel.length,
};

const services = IdAllocator.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("Codex Cloud exec", () => {
  it.live("keeps host credentials and local instructions out of the Cloud prompt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cloud-origin-" });
      const path = yield* Path.Path;
      const git = path.join(dir, ".git");
      yield* fs.makeDirectory(path.join(git, "refs"), { recursive: true });
      yield* fs.makeDirectory(path.join(git, "objects"));
      const head = "a".repeat(40);
      yield* fs.writeFileString(path.join(git, "HEAD"), head + "\n");
      yield* fs.writeFileString(path.join(dir, "AGENTS.md"), "host-only");
      const origin = (url: string) =>
        fs.writeFileString(path.join(git, "config"), `[remote "origin"]\nurl = ${url}\n`);
      yield* origin("https://user:private-value@github.com/Acme/Repo.git?access=private-value");
      const prompt = yield* codexCloudPrompt(dir, "task");
      expect(prompt).toContain("github.com/acme/repo");
      expect(prompt).toContain(head);
      expect(prompt).not.toMatch(/private-value|host-only/u);
      expect(prompt).not.toContain(dir);
      yield* origin("file:///private-value/acme/repo");
      const local = yield* codexCloudPrompt(dir, "task");
      expect(local).not.toContain("private-value");
      expect(local).not.toContain(head);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("projects items, persists the Cloud UUID, and resumes that UUID on the next run", () =>
    Effect.gen(function* () {
      const { projection, invocations } = yield* runScenario({
        name: "codex-cloud-resume",
        guarded: true,
        config: { cloudEnvId: "env-default", cloudEnvIds: ["env-explicit"] },
        options: [{ id: "cloudEnv", value: "env-explicit" }],
        steps: [
          { type: "message", text: "--first prompt" },
          { type: "message", text: "second prompt", attachments: [image] },
        ],
      });
      expect(projection.runs.map((run) => run.status)).toEqual(["completed", "completed"]);
      expect(projection.providerThreads.map((thread) => thread.nativeThreadRef?.nativeId)).toEqual([
        UUID,
      ]);
      expect(
        projection.messages
          .filter((message) => message.role === "assistant")
          .map((message) => message.text),
      ).toEqual(["Reply to --first prompt", "Reply to second prompt"]);
      const commands = projection.turnItems.filter((item) => item.type === "command_execution");
      expect(commands.map((item) => item.output)).toEqual(["/cloud/workspace", "/cloud/workspace"]);
      expect(commands[0]?.id).not.toBe(commands[1]?.id);
      expect(projection.providerTurns[0]?.turnTokenUsage).toMatchObject({
        inputTokens: 21,
        cachedInputTokens: 9,
        outputTokens: 12,
      });
      expect(projection.providerTurns[1]?.turnTokenUsage).toBeUndefined();
      const [first, second] = yield* invocations;
      assert(first && "args" in first && second && "args" in second);
      expect(first).toMatchObject({
        args: [
          "exec",
          "--cloud",
          "--env=env-explicit",
          "--model=fixture-model",
          "--json",
          "--",
          "-",
        ],
        prompt: expect.stringMatching(
          /^<t3_cloud_context>[\s\S]*AGENTS\.md[\s\S]*<\/t3_cloud_context>\n\n--first prompt$/u,
        ),
      });
      expect(second).toEqual({
        args: [
          "exec",
          "--cloud",
          "resume",
          UUID,
          "--json",
          "-i",
          expect.stringMatching(/cloud-fixture-image\.png$/u),
          "--",
          "-",
        ],
        prompt: "second prompt",
        cwd: first.cwd,
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live.each([
    {
      prompt: "approval",
      message: "waiting for approval or user input",
      failureClass: "permission_error",
      expectsThread: true,
    },
    {
      prompt: "failure",
      message: "Usage limit reached",
      failureClass: "usage_limit",
      expectsThread: true,
    },
    {
      prompt: "invalid-diagnostic",
      message: "emitted malformed JSONL",
      failureClass: "provider_error",
      expectsThread: true,
    },
    {
      prompt: "malformed",
      message: "emitted malformed JSONL",
      failureClass: "provider_error",
      expectsThread: true,
    },
    {
      prompt: "active",
      message: "Cloud does not support steering",
      failureClass: "provider_error",
      expectsThread: false,
    },
    {
      prompt: "disconnect-before-start",
      message: "Cloud stream ended",
      failureClass: "provider_error",
      expectsThread: false,
    },
  ])(
    "settles a Cloud $prompt exit with an actionable failure",
    ({ prompt, message, failureClass, expectsThread }) =>
      Effect.gen(function* () {
        const { projection, invocations } = yield* runScenario({
          name: `codex-cloud-${prompt}`,
          steps: [{ type: "message", text: prompt }],
        });
        expect(projection.runs[0]?.status).toBe("failed");
        const failure = projection.turnItems.find((item) => item.type === "error")?.failure;
        expect(failure).toMatchObject({
          class: failureClass,
          message: expect.stringContaining(message),
        });
        expect(projection.providerThreads[0]?.nativeThreadRef?.nativeId).toBe(
          expectsThread ? UUID : undefined,
        );
        if (expectsThread) {
          expect(
            projection.turnItems.find((item) => item.type === "command_execution")?.status,
          ).toBe("interrupted");
        }
        expect(yield* invocations).toMatchObject([
          {
            args: ["exec", "--cloud", "--model=fixture-model", "--json", "--", "-"],
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live.each(["disconnect", "disconnect-eof", "interaction-disconnect"] as const)(
    "reports a mid-turn Cloud %s as a lost connection and preserves the Cloud UUID",
    (prompt) =>
      Effect.gen(function* () {
        const { projection, invocations } = yield* runScenario({
          name: `codex-cloud-${prompt}`,
          steps: [
            { type: "message", text: prompt },
            { type: "message", text: "after disconnect" },
          ],
        });
        expect(projection.runs.map((run) => run.status)).toEqual(["failed", "completed"]);
        expect(projection.turnItems.some((item) => item.type === "run_interrupt_result")).toBe(
          false,
        );
        const reason = projection.turnItems.find((item) => item.type === "error")?.failure.message;
        expect(reason).toContain(UUID);
        if (prompt === "interaction-disconnect") {
          expect(projection.turnItems.find((item) => item.type === "system_notice")).toMatchObject({
            level: "warning",
            message: expect.stringContaining("sign-in"),
          });
          expect(reason).toContain("requested input");
          expect(reason).not.toContain("send a follow-up");
        } else {
          expect(reason).toContain("may still be running");
          expect(reason).not.toContain("send a follow-up");
        }
        expect(projection.turnItems.find((item) => item.type === "command_execution")?.status).toBe(
          "interrupted",
        );
        expect(yield* invocations).toMatchObject([
          { args: ["exec", "--cloud", "--model=fixture-model", "--json", "--", "-"] },
          { args: ["exec", "--cloud", "resume", UUID, "--json", "--", "-"] },
        ]);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "recovers a dropped stream inside one guarded Cloud process without a second submission",
    () =>
      Effect.gen(function* () {
        const { projection, invocations } = yield* runScenario({
          name: "codex-cloud-recovery",
          steps: [{ type: "message", text: "recovery" }],
          guarded: true,
          companion: true,
        });
        expect(yield* invocations).toMatchObject([
          { args: ["--cloud", "--model=fixture-model", "--json", "--", "-"] },
        ]);
        expect(projection.runs.map((run) => run.status)).toEqual(["completed"]);
        expect(projection.turnItems.filter((item) => item.type === "system_notice")).toMatchObject([
          { message: "Recovered the Codex Cloud turn from history." },
        ]);
        expect(
          projection.turnItems.filter((item) => item.type === "assistant_message"),
        ).toMatchObject([{ text: "Reply to recovery" }]);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("sends SIGINT once the Cloud turn starts and settles the run before resuming", () =>
    Effect.gen(function* () {
      const { projection, invocations } = yield* runScenario({
        name: "codex-cloud-interrupt",
        config: { cloudEnvId: "env-default" },
        steps: [
          { type: "message", text: "interrupt" },
          { type: "interrupt", targetRunIndex: 1, waitForTurnItemType: "reasoning" },
          { type: "message", text: "after interrupt" },
        ],
      });
      expect(projection.runs.map((run) => run.status)).toEqual(["interrupted", "completed"]);
      expect(yield* invocations).toMatchObject([
        {
          args: [
            "exec",
            "--cloud",
            "--env=env-default",
            "--model=fixture-model",
            "--json",
            "--",
            "-",
          ],
        },
        { signal: "SIGINT" },
        { args: ["exec", "--cloud", "resume", UUID, "--json", "--", "-"] },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("asks Cloud to interrupt a running turn when its session closes", () =>
    Effect.gen(function* () {
      const { projection, invocations } = yield* runScenario({
        name: "codex-cloud-close",
        closeWhileRunning: true,
        steps: [{ type: "message", text: "interrupt" }],
      });
      expect(projection.runs[0]?.status).toBe("running");
      expect(yield* invocations).toMatchObject([
        { prompt: expect.stringMatching(/\n\ninterrupt$/u) },
        { signal: "SIGINT" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("refuses a run when the thread requires T3 approval enforcement", () =>
    Effect.gen(function* () {
      const { projection, invocations } = yield* runScenario({
        name: "codex-cloud-restricted",
        runtimeMode: "approval-required",
        steps: [{ type: "message", text: "do not submit" }],
      });
      expect(projection.runs[0]?.status).toBe("failed");
      expect(projection.turnItems.find((item) => item.type === "error")?.failure.message).toContain(
        "Full access",
      );
      expect((yield* Effect.result(invocations))._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "distinguishes an old CLI, API-key auth, and a ChatGPT login on a supported prerelease",
    () =>
      Effect.gen(function* () {
        const { binaryPath, env } = yield* fixture();
        expect(
          yield* checkCodexCloudProviderStatus(binaryPath, {
            ...env,
            TEST_CODEX_VERSION: "0.173.0",
          }),
        ).toMatchObject({
          installed: true,
          status: "error",
          version: "0.173.0",
          message: expect.stringContaining("exec --cloud"),
        });
        expect(
          yield* checkCodexCloudProviderStatus(binaryPath, {
            ...env,
            TEST_CODEX_AUTH: "an API key",
          }),
        ).toMatchObject({ status: "warning", auth: { status: "unauthenticated" } });
        expect(yield* checkCodexCloudProviderStatus(binaryPath, env)).toMatchObject({
          status: "ready",
          auth: { status: "authenticated" },
          version: "0.176.0-alpha.1",
        });
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("refreshes a populated Cloud cache even when the first model list is stale", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { binaryPath, env } = yield* fixture(true);
      const cwd = path.dirname(binaryPath);
      yield* fs.writeFileString(
        path.join(cwd, "models_cache.json"),
        JSON.stringify({ fetched_at: "2020-01-01T00:00:00Z", models: [{ slug: "old-model" }] }),
      );
      const environment = { ...env, CODEX_HOME: cwd };
      const models = yield* discoverCodexCloudModels({ binaryPath, cwd, environment });
      expect(models).toEqual([{ slug: "new-model", name: "Live new-model" }]);
      const offline = yield* discoverCodexCloudModels({
        binaryPath: path.join(cwd, "missing"),
        cwd,
        environment,
      });
      expect(offline).toEqual([{ slug: "new-model", name: "new-model" }]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "prefers visible models from CODEX_HOME/models_cache.json in priority order over the static catalog",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-models-cache-" });
        yield* fs.writeFileString(
          path.join(codexHome, "models_cache.json"),
          JSON.stringify({
            models: [
              {
                slug: "gpt-6.2-astra",
                display_name: "GPT-6.2-Astra",
                visibility: "list",
                priority: 2,
              },
              { slug: "hidden-internal", display_name: "Hidden", visibility: "hide", priority: 0 },
              { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list", priority: 1 },
            ],
          }),
        );
        const cached = yield* readCodexModelsCache({ CODEX_HOME: codexHome });
        const models = codexCloudModels({}, undefined, cached);
        expect(models.map(({ slug, name }) => ({ slug, name }))).toEqual([
          { slug: "Default", name: "Cloud default" },
          { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
          { slug: "gpt-6.2-astra", name: "GPT-6.2-Astra" },
        ]);
        expect(models[1]?.capabilities?.optionDescriptors?.[0]?.id).toBe("cloudEnv");
      }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
