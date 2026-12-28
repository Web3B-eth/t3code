// Temporary threads keep OpenCode's history, command output, snapshots and log in a folder T3 can
// delete. OpenCode shares one data folder per process, so each such folder has its own server.
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as P from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";

type Lender = Pick<OpenCode2Server.OpenCode2Server["Service"], "withConnection">;

const unavailable = (detail: string, cause?: unknown) =>
  new OpenCodeRuntime.OpenCodeRuntimeError({
    operation: "startIsolatedServer",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

export class IsolatedServers extends Context.Reference<{
  /** The server whose data lives in this folder; started when first borrowed. */
  readonly serverFor: (
    directory: string,
  ) => Effect.Effect<Lender, OpenCodeRuntime.OpenCodeRuntimeError>;
  /** Stops that server and never starts one for the folder again. */
  readonly retire: (directory: string) => Effect.Effect<void>;
}>("@t3tools/provider-opencode/server/v2/IsolatedServers", {
  defaultValue: () => ({
    serverFor: () => Effect.fail(unavailable("This OpenCode cannot run temporary threads.")),
    retire: () => Effect.void,
  }),
}) {}

const decodeInlineConfig = Schema.decodeOption(fromLenientJson(Schema.Unknown));
const encodeInlineConfig = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Runs the user's shell without the data folder, which other tools would also store things in. */
export const shellWrapper = (shell: string, dataHome: string | undefined) =>
  [
    "#!/bin/sh",
    dataHome === undefined
      ? "unset XDG_DATA_HOME"
      : `XDG_DATA_HOME=${shellQuote(dataHome)}; export XDG_DATA_HOME`,
    `exec ${shellQuote(shell)} "$@"`,
    "",
  ].join("\n");

const prepareEnvironment = Effect.fn("IsolatedServers.prepareEnvironment")(function* (
  directory: string,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...environment, XDG_DATA_HOME: path.join(directory, "data") };
  if ((yield* HostProcess.Platform) === "win32") return env;
  const config = Option.getOrUndefined(
    decodeInlineConfig(environment.OPENCODE_CONFIG_CONTENT ?? "{}"),
  );
  if (!P.isReadonlyObject(config)) {
    return yield* unavailable("OPENCODE_CONFIG_CONTENT is not a JSON object.");
  }
  const shell =
    [config.shell, environment.SHELL].find(
      (candidate): candidate is string => P.isString(candidate) && path.isAbsolute(candidate),
    ) ?? "/bin/sh";
  // OpenCode picks a shell's arguments by its file name, so the wrapper keeps it.
  const wrapper = path.join(directory, "bin", path.basename(shell));
  yield* fileSystem.makeDirectory(path.dirname(wrapper), { recursive: true });
  yield* fileSystem.writeFileString(wrapper, shellWrapper(shell, environment.XDG_DATA_HOME));
  yield* fileSystem.chmod(wrapper, 0o700);
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT: yield* encodeInlineConfig({ ...config, shell: wrapper }),
  };
});

export const make = Effect.fn("IsolatedServers.make")(function* (
  input: Omit<Parameters<typeof OpenCode2Server.make>[0], "serverUrl" | "serverPassword">,
) {
  const ownerScope = yield* Effect.scope;
  const services = yield* Effect.context<
    Effect.Services<ReturnType<typeof OpenCode2Server.make>> | FileSystem.FileSystem | Path.Path
  >();
  const mutex = yield* Semaphore.make(1);
  const servers = new Map<string, { readonly server: Lender; readonly scope: Scope.Closeable }>();
  const retired = new Set<string>();

  const start = Effect.fn("IsolatedServers.start")(function* (directory: string) {
    const environment = yield* prepareEnvironment(directory, input.environment);
    return yield* OpenCode2Server.make({
      ...input,
      environment,
      serverUrl: "",
      serverPassword: "",
    });
  });

  return IsolatedServers.of({
    serverFor: Effect.fn("IsolatedServers.serverFor")(function (directory) {
      return mutex.withPermit(
        Effect.gen(function* () {
          if (retired.has(directory))
            return yield* unavailable("The temporary thread was deleted.");
          const known = servers.get(directory);
          if (known !== undefined) return known.server;
          const scope = yield* Scope.fork(ownerScope);
          const server = yield* start(directory).pipe(
            // First: `services` was read where the owner's own scope is in it.
            Effect.provideService(Scope.Scope, scope),
            Effect.provide(services),
            Effect.mapError((cause) =>
              OpenCodeRuntime.isOpenCodeRuntimeError(cause)
                ? cause
                : unavailable("Could not prepare the temporary thread's folder.", cause),
            ),
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
          );
          servers.set(directory, { server, scope });
          return server;
        }),
      );
    }),
    retire: Effect.fn("IsolatedServers.retire")(function (directory) {
      return mutex.withPermit(
        Effect.suspend(() => {
          retired.add(directory);
          const known = servers.get(directory);
          servers.delete(directory);
          return known === undefined ? Effect.void : Scope.close(known.scope, Exit.void);
        }),
      );
    }),
  });
});
