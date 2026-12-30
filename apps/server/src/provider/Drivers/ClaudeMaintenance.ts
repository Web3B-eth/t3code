import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceResolverServices,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { resolveClaudeHomePath } from "./ClaudeHome.ts";

const NATIVE_RELEASES = "https://downloads.claude.ai/claude-code-releases";
const UpdateChannelSettings = fromLenientJson(
  Schema.Struct({ autoUpdatesChannel: Schema.optional(Schema.Literals(["latest", "stable"])) }),
);
const NativeVersion = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/));

const launcher = /\/\.local\/bin\/claude(?:\.exe)?$/i;
const defaultInstall = /\/\.local\/share\/claude\//i;
const versionedInstall = /\/claude\/versions\//i;

function installPrefix(commandPath: string, suffix: RegExp) {
  const normalized = commandPath.replaceAll("\\", "/");
  if (!/^(?:[a-z]:)?\//i.test(normalized)) return undefined;
  const match = suffix.exec(normalized);
  if (!match) return undefined;
  // Slice the original spelling and keep the separator for / and drive roots.
  const prefix = commandPath.slice(0, match.index);
  return !prefix || /^[a-z]:$/i.test(prefix) ? commandPath.slice(0, match.index + 1) : prefix;
}

const update = makePackageManagedProviderMaintenanceResolver({
  provider: ProviderDriverKind.make("claudeAgent"),
  npmPackageName: "@anthropic-ai/claude-code",
  mise: { tool: "claude" },
  nativeUpdate: {
    args: ["update"],
    env: ({ resolvedCommandPath, realCommandPath, platform }) => {
      // Accounts can share a launcher. Claude relinks it under HOME and stores versions under XDG_DATA_HOME.
      const home =
        installPrefix(resolvedCommandPath, launcher) ??
        installPrefix(resolvedCommandPath, defaultInstall) ??
        installPrefix(realCommandPath, defaultInstall);
      if (!home) return {};
      const data =
        installPrefix(realCommandPath, versionedInstall) ??
        installPrefix(resolvedCommandPath, versionedInstall);
      return platform === "win32" ? { USERPROFILE: home } : { HOME: home, XDG_DATA_HOME: data };
    },
    // On Unix the native launcher links into ${XDG_DATA_HOME:-~/.local/share}/claude/versions; a
    // plain file at ~/.local/bin/claude is a wrapper whose owner `claude update` cannot see.
    isCommandPath: (commandPath) => {
      const normalized = normalizeCommandPath(commandPath);
      return (
        normalized.endsWith("/.local/bin/claude.exe") ||
        defaultInstall.test(normalized) ||
        versionedInstall.test(normalized)
      );
    },
    requiresCommandPath: true,
  },
});

const readUpdateChannel = Effect.fn("ClaudeMaintenance.readUpdateChannel")(function* (
  updateEnv: NodeJS.ProcessEnv | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = { ...(yield* HostProcess.Environment), ...updateEnv };
  const platform = yield* HostProcess.Platform;
  const managedDirectory =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode"
      : platform === "win32"
        ? path.join(environment.PROGRAMFILES || "C:\\Program Files", "ClaudeCode")
        : "/etc/claude-code";
  const dropInDirectory = path.join(managedDirectory, "managed-settings.d");
  const dropIns = yield* fs.readDirectory(dropInDirectory).pipe(Effect.orElseSucceed(() => []));
  const home = platform === "win32" ? environment.USERPROFILE : environment.HOME;
  const configDirectory = yield* resolveClaudeHomePath({ homePath: "" }, environment).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home || (yield* HostProcess.HomeDirectory)),
  );
  const settingsPaths = [
    path.join(configDirectory, "settings.json"),
    path.join(managedDirectory, "managed-settings.json"),
    ...dropIns
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .toSorted()
      .map((name) => path.join(dropInDirectory, name)),
  ];
  const channels = yield* Effect.forEach(settingsPaths, (settingsPath) =>
    fs.readFileString(settingsPath).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(UpdateChannelSettings)),
      Effect.map((settings) => settings.autoUpdatesChannel),
      Effect.orElseSucceed(() => undefined),
    ),
  );
  return channels.findLast((channel) => channel !== undefined) ?? "latest";
});

const resolveClaudeMaintenance = Effect.fn("ClaudeMaintenance.resolve")(function* (
  capabilities: ProviderMaintenanceCapabilities,
) {
  if (capabilities.update?.lockKey !== "claudeAgent-native") return capabilities;
  const channel = yield* readUpdateChannel(capabilities.update.env);
  const client = yield* HttpClient.HttpClient;
  const url = `${NATIVE_RELEASES}/${channel}`;
  return {
    ...capabilities,
    latestVersion: null,
    latestVersionCacheKey: url,
    lookupLatestVersion: client.get(url).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.map((text) => text.trim()),
      Effect.flatMap(Schema.decodeUnknownEffect(NativeVersion)),
      Effect.timeoutOption("4 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    ),
  };
});

export const makeClaudeMaintenanceResolution = Effect.fn("ClaudeMaintenance.make")(function* (
  options: Parameters<typeof resolveProviderMaintenanceCapabilitiesEffect>[1],
) {
  const services = yield* Effect.context<
    ProviderMaintenanceResolverServices | HttpClient.HttpClient
  >();
  const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
    resolveProviderMaintenanceCapabilitiesEffect(update, options).pipe(
      Effect.provideContext(services),
    ),
  );
  const resolve: typeof resolveInstallation = (refreshOptions) =>
    resolveInstallation(refreshOptions).pipe(
      Effect.flatMap(resolveClaudeMaintenance),
      Effect.provideContext(services),
    );
  return resolve;
});
