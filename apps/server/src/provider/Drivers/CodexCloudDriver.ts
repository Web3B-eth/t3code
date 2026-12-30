import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { CodexCloudSettings } from "@t3tools/contracts/settings";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ServerConfig } from "../../config.ts";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import {
  codexCloudCapabilities,
  codexCloudSelectionTransition,
} from "../../orchestration-v2/Adapters/CodexCloudAdapterSupport.ts";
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
import { makeCodexMaintenance } from "./CodexMaintenance.ts";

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
    const processEnv = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment),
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
    const providerScope = yield* Scope.Scope;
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
      Effect.provideService(Scope.Scope, providerScope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
    );
    const maintenance = yield* makeCodexMaintenance(
      config,
      binaryPath,
      processEnv,
      processEnv.CODEX_HOME || pathService.join(homeDir, ".codex"),
    );
    const snapshot = yield* makeManagedServerProvider({
      ...maintenance,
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
    const capabilities = codexCloudCapabilities((yield* HostProcess.Platform) !== "win32");
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: CODEX_CLOUD_DRIVER,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: codexCloudSelectionTransition(config),
      loadModule: () => import("../../orchestration-v2/Adapters/CodexCloudAdapter.ts"),
      create: ({ createCodexCloudAdapter }) =>
        createCodexCloudAdapter({
          instanceId,
          config,
          binaryPath,
          environment: processEnv,
          snapshot,
        }),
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
