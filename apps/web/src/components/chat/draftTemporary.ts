import type { ServerProvider } from "@t3tools/contracts/server";

type TemporarySupport = ServerProvider["temporaryThreads"];

/**
 * What a draft asks for when it is sent. A choice goes out even when the provider cannot follow
 * it, so the server refuses the send instead of starting a thread that is kept.
 */
export function draftSendTemporary(
  support: TemporarySupport,
  choice: boolean | undefined,
): boolean | undefined {
  return choice ?? (support === "default" ? true : undefined);
}

/** The new-thread switch, or null where no choice applies. */
export function draftTemporaryControl(input: {
  readonly choice: boolean | undefined;
  readonly activeProvider: Pick<ServerProvider, "instanceId" | "temporaryThreads"> | null;
  readonly multipleModelSelections: ReadonlyArray<{ readonly instanceId: string }> | null;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "temporaryThreads">>;
}): { readonly pressed: boolean; readonly supported: boolean } | null {
  const supports: ReadonlyArray<TemporarySupport> = input.multipleModelSelections?.length
    ? input.multipleModelSelections.map(
        ({ instanceId }) =>
          input.providers.find((provider) => provider.instanceId === instanceId)?.temporaryThreads,
      )
    : [input.activeProvider?.temporaryThreads];
  const supported = supports.every((support) => support !== undefined);
  // A switch left on stays in view after a pick of another provider, so it can be turned off.
  if (!supported && input.choice !== true) return null;
  return {
    pressed: supports.every((support) => draftSendTemporary(support, input.choice) === true),
    supported,
  };
}
