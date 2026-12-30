import { NonNegativeInt, PlanId, type ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CODEX_CLOUD_DRIVER as driver } from "../../provider/CodexCloudProvider.ts";

export const CloudThreadId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu),
);

const itemId = { id: Schema.NonEmptyString };
const itemStatus = Schema.Literals(["in_progress", "completed", "failed", "declined"]);
const Item = Schema.Union([
  Schema.Struct({ ...itemId, type: Schema.Literal("agent_message"), text: Schema.String }),
  Schema.Struct({ ...itemId, type: Schema.Literal("reasoning"), text: Schema.String }),
  Schema.Struct({
    ...itemId,
    type: Schema.Literal("command_execution"),
    command: Schema.String,
    aggregated_output: Schema.String,
    exit_code: Schema.NullOr(Schema.Int),
    status: itemStatus,
  }),
  Schema.Struct({
    ...itemId,
    type: Schema.Literal("file_change"),
    changes: Schema.Array(
      Schema.Struct({
        path: Schema.NonEmptyString,
        kind: Schema.Literals(["add", "delete", "update"]),
      }),
    ),
    status: itemStatus,
  }),
  Schema.Struct({
    ...itemId,
    type: Schema.Literal("web_search"),
    query: Schema.String,
  }),
  Schema.Struct({
    ...itemId,
    type: Schema.Literal("mcp_tool_call"),
    server: Schema.String,
    tool: Schema.String,
    arguments: Schema.Unknown,
    result: Schema.Unknown,
    error: Schema.NullOr(Schema.Struct({ message: Schema.String })),
    status: itemStatus,
  }),
  Schema.Struct({
    ...itemId,
    type: Schema.Literal("collab_tool_call"),
    tool: Schema.String,
    prompt: Schema.NullOr(Schema.String),
    receiver_thread_ids: Schema.Array(Schema.String),
    status: itemStatus,
  }),
  Schema.Struct({
    ...itemId,
    type: Schema.Literal("todo_list"),
    items: Schema.Array(Schema.Struct({ text: Schema.NonEmptyString, completed: Schema.Boolean })),
  }),
  Schema.Struct({ ...itemId, type: Schema.Literal("error"), message: Schema.String }),
]);

// codex exec serializes whole item snapshots. The item counter starts over in each subprocess.
const Event = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("cloud.connection"),
    state: Schema.Literals(["reconnecting", "connected", "recovered", "lost"]),
    cause: Schema.String.check(
      Schema.isPattern(/^(?:eof|timeout|grpc-[0-9]{1,2}|protocol|refresh|history|unknown)$/u),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("thread.started"), thread_id: CloudThreadId }),
  Schema.Struct({ type: Schema.Literal("turn.started") }),
  Schema.Struct({
    type: Schema.Literal("turn.completed"),
    usage: Schema.Struct({
      input_tokens: NonNegativeInt,
      cached_input_tokens: NonNegativeInt,
      cache_write_input_tokens: Schema.optionalKey(NonNegativeInt),
      output_tokens: NonNegativeInt,
      reasoning_output_tokens: NonNegativeInt,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.failed"),
    error: Schema.Struct({ message: Schema.String }),
  }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  Schema.Struct({
    type: Schema.Literals(["item.started", "item.updated", "item.completed"]),
    item: Item,
  }),
]);
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Event));
// Ignore future event and item types while still reporting corrupt rows of known types.
const decodeTag = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      item: Schema.optionalKey(Schema.Struct({ type: Schema.String, id: Schema.NonEmptyString })),
    }),
  ),
);
const itemTypes = new Set<string>(Item.members.map((member) => member.fields.type.literal));
const eventTypes = new Set<string>([
  "cloud.connection",
  "thread.started",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "error",
  "item.started",
  "item.updated",
  "item.completed",
]);

export function decodeCodexCloudLine(line: string) {
  const decoded = decodeEvent(line);
  if (Option.isSome(decoded)) return decoded.value;
  const tag = decodeTag(line);
  if (
    Option.isSome(tag) &&
    (!eventTypes.has(tag.value.type) ||
      (tag.value.type.startsWith("item.") && tag.value.item && !itemTypes.has(tag.value.item.type)))
  )
    return undefined;
  return null;
}

type ItemProjection = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { type: "turn_item.updated" | "message.updated" }
>;

export function projectCodexCloudItem(input: {
  readonly event: Extract<typeof Event.Type, { readonly item: unknown }>;
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: ProviderTurnId;
  readonly ids: IdAllocator.IdAllocatorV2Derive;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly now: DateTime.Utc;
}): ReadonlyArray<ItemProjection> {
  const { event, turn, providerTurnId, ids, ordinal, startedAt, now } = input;
  const { item } = event;
  const nativeItemId = `${providerTurnId}:${item.id}`;
  const done = event.type === "item.completed";
  const status = !done
    ? "running"
    : "status" in item && item.status === "failed"
      ? "failed"
      : "status" in item && item.status === "declined"
        ? "cancelled"
        : "completed";
  const base = {
    id: ids.turnItemFromProviderItem({ driver, nativeItemId }),
    threadId: turn.threadId,
    runId: turn.runId,
    nodeId: turn.rootNodeId,
    providerThreadId: turn.providerThread.id,
    providerTurnId,
    nativeItemRef: { driver, nativeId: item.id, strength: "weak" as const },
    parentItemId: null,
    ordinal,
    status,
    title: null,
    startedAt,
    completedAt: done ? now : null,
    updatedAt: now,
  } as const;
  const row = (turnItem: OrchestrationV2TurnItem): ItemProjection => ({
    type: "turn_item.updated",
    driver,
    turnItem,
  });
  switch (item.type) {
    case "agent_message": {
      const message: OrchestrationV2ConversationMessage = {
        id: ids.messageFromProviderItem({ driver, nativeItemId }),
        threadId: base.threadId,
        runId: base.runId,
        nodeId: base.nodeId,
        role: "assistant",
        text: item.text,
        attachments: [],
        streaming: !done,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: startedAt,
        updatedAt: now,
      };
      return [
        { type: "message.updated", driver, message },
        row({
          ...base,
          type: "assistant_message",
          messageId: message.id,
          text: item.text,
          streaming: !done,
        }),
      ];
    }
    case "reasoning":
      return [row({ ...base, type: "reasoning", text: item.text, streaming: !done })];
    case "command_execution":
      return [
        row({
          ...base,
          type: "command_execution",
          title: item.command,
          input: item.command,
          ...(item.aggregated_output ? { output: item.aggregated_output } : {}),
          ...(item.exit_code === null ? {} : { exitCode: item.exit_code }),
        }),
      ];
    case "file_change":
      return item.changes.length === 0
        ? []
        : [
            row({
              ...base,
              type: "file_change",
              fileName: item.changes[0]!.path,
              changes: item.changes.map(({ path, kind }) => ({ path, operation: kind })),
            }),
          ];
    case "web_search":
      return [row({ ...base, type: "web_search", patterns: item.query ? [item.query] : [] })];
    case "mcp_tool_call":
      return [
        row({
          ...base,
          type: "dynamic_tool",
          toolName: `${item.server}.${item.tool}`,
          input: item.arguments,
          ...(done
            ? { output: item.error ? makeProviderFailure(item.error).message : item.result }
            : {}),
        }),
      ];
    case "collab_tool_call":
      return [
        row({
          ...base,
          type: "dynamic_tool",
          toolName: item.tool,
          input: item.prompt,
          ...(done ? { output: item.receiver_thread_ids } : {}),
        }),
      ];
    case "todo_list":
      return [
        row({
          ...base,
          type: "todo_list",
          planId: PlanId.make(base.id),
          steps: item.items.map(({ text, completed }, index) => ({
            id: String(index),
            text,
            status: completed ? "completed" : "pending",
          })),
        }),
      ];
    case "error":
      return [
        row({
          ...base,
          type: "system_notice",
          level: "warning",
          message: makeProviderFailure(item).message,
        }),
      ];
  }
}
