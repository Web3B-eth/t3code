import {
  type CodexCloudSettings,
  ProviderDriverKind,
  type ModelSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { ProviderCatalog } from "@t3tools/provider-core/server/ModelCatalog";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  buildSelectOptionDescriptor,
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess } from "effect/process";
import type * as CodexSchema from "effect-codex-app-server/schema";

import { withCodexAppServerClient } from "./CodexProvider.ts";

export const CODEX_CLOUD_DRIVER = ProviderDriverKind.make("codexCloud");
export const CODEX_CLOUD_NAME = "Codex Cloud";
export const CODEX_CLOUD_DEFAULT_MODEL = "Default";
const CLOUD_ENV_OPTION = "cloudEnv";

// A host credential guard wraps every Cloud invocation. Maintenance still resolves the CLI itself.
export function codexCloudCommand(binaryPath: string, environment: NodeJS.ProcessEnv) {
  const launcher = environment.T3CODE_CODEX_CLOUD_LAUNCHER?.trim();
  return launcher
    ? { binaryPath: launcher, prefixArgs: [binaryPath] }
    : { binaryPath, prefixArgs: [] };
}
const INFER_ENVIRONMENT = "infer-from-repository";

export interface CodexCloudCatalogModel {
  readonly slug: string;
  readonly name: string;
}

const CodexModelsCache = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      slug: Schema.NonEmptyString,
      display_name: Schema.optionalKey(Schema.String),
      visibility: Schema.optionalKey(Schema.String),
      priority: Schema.optionalKey(Schema.Number),
    }),
  ),
});
const decodeCodexModelsCache = Schema.decodeUnknownOption(Schema.fromJsonString(CodexModelsCache));

export const readCodexModelsCache = Effect.fn("CodexCloudProvider.readModelsCache")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const configuredHome = environment.CODEX_HOME?.trim();
  const codexHome = configuredHome
    ? expandHomePath(configuredHome, homeDir)
    : path.join(homeDir, ".codex");
  const raw = yield* fs
    .readFileString(path.join(codexHome, "models_cache.json"))
    .pipe(Effect.option);
  return Option.flatMap(raw, decodeCodexModelsCache).pipe(
    Option.map((cache): ReadonlyArray<CodexCloudCatalogModel> =>
      cache.models
        .filter((model) => model.visibility !== "hide")
        .toSorted(
          (left, right) =>
            (left.priority ?? Number.MAX_SAFE_INTEGER) -
            (right.priority ?? Number.MAX_SAFE_INTEGER),
        )
        .map((model) => ({
          slug: model.slug,
          name: model.display_name?.trim() || model.slug,
        })),
    ),
    Option.getOrElse((): ReadonlyArray<CodexCloudCatalogModel> => []),
  );
});

const discoverCodexAppServerModels = Effect.fn("CodexCloudProvider.discoverAppServerModels")(
  function* (input: {
    readonly binaryPath: string;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const { client } = yield* withCodexAppServerClient({
      ...codexCloudCommand(input.binaryPath, input.environment),
      cwd: input.cwd,
      environment: input.environment,
    });
    const models: CodexCloudCatalogModel[] = [];
    let cursor: string | null | undefined = undefined;
    do {
      const response: CodexSchema.V2ModelListResponse = yield* client.request(
        "model/list",
        cursor ? { cursor } : {},
      );
      for (const model of response.data) {
        if (model.hidden) continue;
        models.push({
          slug: model.model,
          name: model.displayName.trim() || model.model,
        });
      }
      cursor = response.nextCursor;
    } while (cursor);
    return models;
  },
);

export const discoverCodexCloudModels = Effect.fn("CodexCloudProvider.discoverModels")(
  function* (input: {
    readonly binaryPath: string;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const cached = yield* readCodexModelsCache(input.environment);
    if (cached.length > 0) return cached;
    return yield* discoverCodexAppServerModels(input).pipe(
      Effect.scoped,
      Effect.timeoutOption("5 seconds"),
      Effect.orElseSucceed(() => Option.none<ReadonlyArray<CodexCloudCatalogModel>>()),
      Effect.map(Option.getOrElse((): ReadonlyArray<CodexCloudCatalogModel> => [])),
    );
  },
);

function environmentChoices(config: CodexCloudSettings) {
  return [
    ...new Set([...(config.cloudEnvId ? [config.cloudEnvId] : []), ...(config.cloudEnvIds ?? [])]),
  ];
}

export function codexCloudEnvironment(config: CodexCloudSettings, selection: ModelSelection) {
  const id = selection.options?.find((option) => option.id === CLOUD_ENV_OPTION)?.value;
  if (id === INFER_ENVIRONMENT) return undefined;
  if (id === undefined) return config.cloudEnvId;
  return typeof id === "string" && environmentChoices(config).includes(id) ? id : null;
}

export function codexCloudModels(
  config: CodexCloudSettings,
  catalog: ProviderCatalog | undefined,
  discoveredModels?: ReadonlyArray<CodexCloudCatalogModel>,
): ReadonlyArray<ServerProviderModel> {
  const options = buildSelectOptionDescriptor({
    id: CLOUD_ENV_OPTION,
    label: "Cloud environment",
    options: [
      {
        value: INFER_ENVIRONMENT,
        label: "Infer from repository",
        isDefault: config.cloudEnvId === undefined,
      },
      ...environmentChoices(config).map((id) => ({
        value: id,
        label: id,
        isDefault: id === config.cloudEnvId,
      })),
    ],
  });
  const capabilities = { optionDescriptors: [options] };
  const sourceModels =
    discoveredModels && discoveredModels.length > 0
      ? discoveredModels
      : (catalog?.models ?? [])
          .filter((model) => model.status === "current")
          .map(({ slug, name }) => ({ slug, name }));
  const seen = new Set<string>([CODEX_CLOUD_DEFAULT_MODEL]);
  const models: ServerProviderModel[] = [
    {
      slug: CODEX_CLOUD_DEFAULT_MODEL,
      name: "Cloud default",
      isCustom: false,
      isDefault: true,
      capabilities,
    },
  ];
  for (const { slug, name } of sourceModels) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    models.push({ slug, name, isCustom: false, capabilities });
  }
  return models;
}

export const checkCodexCloudProviderStatus = Effect.fn("CodexCloudProvider.checkStatus")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const env = providerProbeEnvironment(environment);
  const launch = codexCloudCommand(binaryPath, environment);
  const run = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const command = yield* resolveSpawnCommand(launch.binaryPath, [...launch.prefixArgs, ...args], {
      env,
    });
    return yield* spawnAndCollect(
      binaryPath,
      ChildProcess.make(command.command, command.args, { env, shell: command.shell }),
    ).pipe(Effect.timeout("5 seconds"));
  });
  const versionResult = yield* run(["--version"]).pipe(Effect.result);
  const auth = { status: "unknown" } as const;
  if (versionResult._tag === "Failure" || versionResult.success.code !== 0) {
    return {
      installed: versionResult._tag === "Failure" && !isCommandMissingCause(versionResult.failure),
      version: null,
      status: "error",
      auth,
      message: "Could not run Codex. Install the CLI or set the Codex Cloud binary path.",
    } satisfies ProviderProbeResult;
  }
  const version = parseCliVersionResult(
    versionResult.success,
    (output) => /\bcodex-cli\s+(\d+\.\d+\.\d+(?:-[\w.-]+)?)/u.exec(output)?.[1] ?? null,
  );
  // The help probe works for prereleases and backports without opening a provider session.
  const help = yield* run(["exec", "--help"]).pipe(Effect.option);
  if (
    help._tag === "None" ||
    help.value.code !== 0 ||
    !/^\s+--cloud\s*$/mu.test(help.value.stdout)
  ) {
    return {
      installed: true,
      version,
      status: "error",
      auth,
      message:
        "Codex Cloud needs a CLI with codex exec --cloud. Install 0.175.0 or newer, or 0.176.0-alpha.1.",
    } satisfies ProviderProbeResult;
  }
  const login = yield* run(["login", "status"]).pipe(Effect.option);
  if (
    login._tag === "Some" &&
    login.value.code === 0 &&
    /Logged in using ChatGPT/u.test(login.value.stdout + login.value.stderr)
  ) {
    return {
      installed: true,
      version,
      status: "ready",
      auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT" },
    } satisfies ProviderProbeResult;
  }
  return {
    installed: true,
    version,
    status: "warning",
    auth: { status: "unauthenticated" },
    message: "Run codex login on the T3 server and sign in with ChatGPT to use Codex Cloud.",
  } satisfies ProviderProbeResult;
});
