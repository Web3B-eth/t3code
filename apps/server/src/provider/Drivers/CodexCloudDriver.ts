import { CodexCloudSettings, ProviderDriverKind, TextGenerationError } from "@t3tools/contracts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { ServerConfig } from "../../config.ts";
import { createCodexCloudAdapterV2 } from "../../orchestration-v2/Adapters/CodexCloudAdapterV2.ts";
import {
  CODEX_CLOUD_DRIVER,
  CODEX_CLOUD_NAME,
  checkCodexCloudProviderStatus,
  codexCloudModels,
  discoverCodexCloudModels,
  readCodexModelsCache,
  type CodexCloudCatalogModel,
} from "../CodexCloudProvider.ts";
import { ProviderDriverError } from "../Errors.ts";

const noTextGeneration = () =>
  Effect.fail(
    new TextGenerationError({
      operation: "generate",
      detail: "Codex Cloud does not provide application text generation.",
    }),
  );
const textGeneration: ProviderTextGeneration = {
  generateBranchName: noTextGeneration,
  generateCommitMessage: noTextGeneration,
  generatePrContent: noTextGeneration,
  generateReviewGuide: noTextGeneration,
  generateThreadTitle: noTextGeneration,
  generateTranscriptionPostProcessing: noTextGeneration,
};

export const CodexCloudDriver = {
  driverKind: CODEX_CLOUD_DRIVER,
  metadata: { displayName: CODEX_CLOUD_NAME, hasDefaultInstance: false },
  configSchema: CodexCloudSettings,
  defaultConfig: (): CodexCloudSettings => ({}),
  create: Effect.fn("CodexCloudDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }: ProviderDriverCreateInput<CodexCloudSettings>) {
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const homeDir = yield* HostProcess.HomeDirectory;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const { cwd: serverCwd } = yield* ServerConfig;
    const binaryPath = expandHomePath(config.binaryPath ?? "codex", homeDir);
    const catalog = yield* ModelCatalog.ModelCatalog;
    const codexCatalog = catalog.current(ProviderDriverKind.make("codex"));
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: CODEX_CLOUD_DRIVER,
      instanceId,
    });
    const stamp = withInstanceIdentity({
      driverKind: CODEX_CLOUD_DRIVER,
      instanceId,
      displayName: displayName ?? CODEX_CLOUD_NAME,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const makeSnapshot = Effect.fn("CodexCloudDriver.snapshot")(function* (
      probe: Parameters<typeof buildServerProvider>[0]["probe"],
      discoveredModels?: ReadonlyArray<CodexCloudCatalogModel>,
    ) {
      return {
        ...stamp(
          buildServerProvider({
            presentation: {
              displayName: CODEX_CLOUD_NAME,
              showInteractionModeToggle: false,
              supportsConversationRollback: false,
              supportedRuntimeModes: ["full-access"],
            },
            checkedAt: DateTime.formatIso(yield* DateTime.now),
            enabled,
            probe,
            models: codexCloudModels(config, yield* codexCatalog, discoveredModels),
          }),
        ),
        supportsTextGeneration: false,
      };
    });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const check = Effect.gen(function* () {
      const probe = yield* checkCodexCloudProviderStatus(binaryPath, processEnv);
      const discovered =
        probe.status === "ready"
          ? yield* discoverCodexCloudModels({
              binaryPath,
              cwd: serverCwd,
              environment: processEnv,
            })
          : yield* readCodexModelsCache(processEnv);
      return yield* makeSnapshot(probe, discovered);
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
    );
    const snapshot = yield* makeManagedServerProvider({
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: CODEX_CLOUD_DRIVER,
            packageName: null,
          }),
        ),
      getSettings: Effect.succeed(config),
      streamSettings: Stream.empty,
      haveSettingsChanged: () => false,
      initialSnapshot: () =>
        readCodexModelsCache(processEnv).pipe(
          Effect.flatMap((cached) =>
            makeSnapshot(
              {
                installed: false,
                version: null,
                status: "warning",
                auth: { status: "unknown" },
              },
              cached,
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
        ),
      checkProvider: check,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CODEX_CLOUD_DRIVER,
            instanceId,
            detail: "Could not initialize the Codex Cloud status probe.",
            cause,
          }),
      ),
    );
    const orchestrationAdapter = yield* createCodexCloudAdapterV2({
      instanceId,
      config,
      binaryPath,
      environment: processEnv,
      snapshot,
    });
    return {
      instanceId,
      driverKind: CODEX_CLOUD_DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    };
  }),
};
