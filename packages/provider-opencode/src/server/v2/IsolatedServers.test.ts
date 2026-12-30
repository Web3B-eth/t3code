import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "../OpenCodeServerLedger.ts";
import * as IsolatedServers from "./IsolatedServers.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";

// Answers /api/info like `opencode serve` 2.0.18, and records the environment it was started with.
const FAKE_SERVER = `import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
const data = process.env.XDG_DATA_HOME;
mkdirSync(data, { recursive: true });
writeFileSync(data + "/started.json", JSON.stringify({ config: process.env.OPENCODE_CONFIG_CONTENT }));
const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ version: "2.0.18", pid: process.pid, urls: [], paths: { tmp: "/tmp" } }));
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write("server listening on http://127.0.0.1:" + server.address().port + "\\n");
});
`;

const layerServices = Layer.mergeAll(
  OpenCode2Client.layer,
  OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const run = (command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(ChildProcess.make(command, args, { env }));
    return yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
  }).pipe(Effect.scoped);

it.live("each folder has its own server, which retiring stops for good", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode2-isolated-" });
    const binaryPath = path.join(root, "opencode");
    yield* fs.writeFileString(path.join(root, "opencode.mjs"), FAKE_SERVER);
    yield* fs.writeFileString(
      binaryPath,
      `#!/bin/sh\nexec "${yield* HostProcess.ExecutablePath}" "${root}/opencode.mjs" "$@"\n`,
    );
    yield* fs.chmod(binaryPath, 0o755);
    const servers = yield* IsolatedServers.make({
      binaryPath,
      directory: root,
      environment: {
        ...(yield* HostProcess.Environment),
        SHELL: "/bin/sh",
        XDG_DATA_HOME: "/usual/data",
        OPENCODE_CONFIG_CONTENT: '{"share":"disabled"}',
      },
    });
    const connect = (directory: string) =>
      servers
        .serverFor(directory)
        .pipe(Effect.flatMap((server) => server.withConnection(Effect.succeed)));

    const one = path.join(root, "threads", "one");
    const two = path.join(root, "threads", "two");
    const first = yield* connect(one);
    const second = yield* connect(two);
    assert.strictEqual((yield* connect(one)).client, first.client);
    assert.notStrictEqual(second.client, first.client);

    // The server keeps its data in the folder; the commands it runs see the usual one.
    const started = JSON.parse(yield* fs.readFileString(path.join(one, "data", "started.json")));
    const config = JSON.parse(started.config);
    assert.deepStrictEqual(config, { share: "disabled", shell: path.join(one, "bin", "sh") });
    const printed = yield* run(config.shell, ["-c", 'printf %s "$XDG_DATA_HOME"'], {
      XDG_DATA_HOME: path.join(one, "data"),
    });
    assert.strictEqual(printed, "/usual/data");

    yield* servers.retire(one);
    if (first.processExit === undefined) return yield* Effect.die("Missing owned process lifetime");
    yield* first.processExit;
    const refused = yield* connect(one).pipe(Effect.flip);
    assert.strictEqual(refused.detail, "The temporary thread was deleted.");
    assert.strictEqual((yield* connect(two)).client, second.client);
  }).pipe(Effect.scoped, Effect.provide(layerServices)),
);

it("the shell wrapper unsets a data folder the user never had, and survives quotes", () => {
  assert.strictEqual(
    IsolatedServers.shellWrapper("/opt/it's/zsh", undefined),
    `#!/bin/sh\nunset XDG_DATA_HOME\nexec '/opt/it'\\''s/zsh' "$@"\n`,
  );
});
