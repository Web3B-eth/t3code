import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import { codexCloudCommand } from "../../apps/server/src/provider/CodexCloudProvider.ts";
import { decodeCodexCloudLine } from "../../apps/server/src/orchestration-v2/Adapters/codexCloudJsonl.ts";
import { codexCloudPrompt } from "../../apps/server/src/orchestration-v2/Adapters/codexCloudPrompt.ts";
import { cases } from "./cases.ts";

class EvaluationError extends Schema.TaggedError<EvaluationError>()("EvaluationError", {
  message: Schema.String,
}) {}
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sample: Schema.Number,
      text: Schema.String,
      actions: Schema.Array(Schema.String),
    }),
  ),
);
const command = Command.make(
  "cloud-bootstrap",
  {
    repo: Flag.String("repo"),
    env: Flag.String("env"),
    model: Flag.String("model"),
    binary: Flag.String("binary").pipe(Flag.withDefault("codex")),
    out: Flag.String("out"),
    baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
    filter: Flag.String("case").pipe(Flag.withDefault("")),
    samples: Flag.Int("samples").pipe(Flag.withDefault(1)),
  },
  (options) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* HostProcess.Environment;
      const launch = codexCloudCommand(options.binary, env);
      const prior = options.baseline
        ? yield* fs
            .readFileString(options.baseline)
            .pipe(Effect.flatMap(Schema.decodeEffect(Results)))
        : [];
      const selected = cases.filter((c) => !options.filter || c.id === options.filter);
      if (!selected.length || options.samples < 1)
        return yield* new EvaluationError({ message: "Check --case and --samples" });
      const rows = [];
      const review = [];
      const key = [];
      for (const fixture of selected) {
        for (let sample = 1; sample <= options.samples; sample++) {
          const previous = prior.find((r) => r.id === fixture.id && r.sample === sample);
          if (options.baseline && !previous)
            return yield* new EvaluationError({ message: "Missing baseline sample" });
          const prompt = yield* codexCloudPrompt(options.repo, fixture.prompt);
          const result = yield* spawnAndCollect(
            launch.binaryPath,
            ChildProcess.make(
              launch.binaryPath,
              [
                ...launch.prefixArgs,
                "exec",
                "--cloud",
                "--env=" + options.env,
                "--model=" + options.model,
                "--json",
                "--",
                "-",
              ],
              { cwd: options.repo, env, stdin: Stream.make(prompt).pipe(Stream.encodeText) },
            ),
          ).pipe(Effect.timeout("5 minutes"));
          const actions = [];
          let text = "";
          let complete = false;
          for (const line of result.stdout.split("\n")) {
            if (!line.trim()) continue;
            const event = decodeCodexCloudLine(line);
            if (event?.type === "turn.completed") complete = true;
            if (event?.type !== "item.completed") continue;
            if (event.item.type === "agent_message") text = event.item.text;
            else if (event.item.type !== "reasoning") actions.push(event.item.type);
          }
          if (result.code !== 0 || !complete || !text)
            return yield* new EvaluationError({ message: "Cloud turn did not finish" });
          const row = { id: fixture.id, sample, text, actions };
          rows.push(row);
          const first = !previous || (yield* Random.nextBoolean);
          review.push({ ...fixture, sample, A: first ? row : previous, B: first ? previous : row });
          key.push({ id: fixture.id, sample, candidate: first ? "A" : "B" });
          yield* Effect.log(`${fixture.id} sample ${sample} completed`);
        }
      }
      yield* fs.makeDirectory(options.out, { recursive: true });
      for (const [name, data] of [
        ["results", rows],
        ["review", review],
        ["answer-key", key],
      ] as const) {
        yield* fs.writeFileString(path.join(options.out, name + ".json"), yield* encode(data));
      }
    }),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
