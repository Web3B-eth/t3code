import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { draftSendTemporary, draftTemporaryControl } from "./draftTemporary";

const provider = (id: string, temporaryThreads?: "optional" | "default") => ({
  instanceId: ProviderInstanceId.make(id),
  ...(temporaryThreads === undefined ? {} : { temporaryThreads }),
});
const byDefault = provider("private", "default");
const optional = provider("opencode", "optional");
const unsupported = provider("codex");
const control = (
  activeProvider: ReturnType<typeof provider>,
  choice?: boolean,
  multiple: ReadonlyArray<ReturnType<typeof provider>> | null = null,
) =>
  draftTemporaryControl({
    choice,
    activeProvider,
    multipleModelSelections: multiple,
    providers: [byDefault, optional, unsupported],
  });

describe("a draft's temporary choice", () => {
  it("follows the provider until the user chooses", () => {
    expect(control(byDefault)).toEqual({ pressed: true, supported: true });
    expect(control(optional)).toEqual({ pressed: false, supported: true });
    expect(control(unsupported)).toBeNull();
    expect(control(byDefault, false)).toEqual({ pressed: false, supported: true });
    expect(control(optional, true)).toEqual({ pressed: true, supported: true });
  });

  it("stays in view, unsupported, after a pick that cannot follow it", () => {
    expect(control(unsupported, true)).toEqual({ pressed: true, supported: false });
    expect(control(byDefault, true, [byDefault, unsupported])).toEqual({
      pressed: true,
      supported: false,
    });
    expect(control(byDefault, undefined, [byDefault, optional])?.pressed).toBe(false);
  });

  it("sends an unsupported choice, so the server refuses instead of keeping the thread", () => {
    expect(draftSendTemporary(undefined, true)).toBe(true);
    expect(draftSendTemporary("default", undefined)).toBe(true);
    expect(draftSendTemporary("default", false)).toBe(false);
    expect(draftSendTemporary("optional", undefined)).toBeUndefined();
  });
});
