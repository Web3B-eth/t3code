import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { forkRevision, isForkVersion } from "@t3tools/shared/forkBuild";

import { APP_VERSION } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const revision = isForkVersion(APP_VERSION)
  ? forkRevision(APP_VERSION, import.meta.env.APP_COMMIT)
  : "";
const displayVersion = revision ? `${APP_VERSION} · ${revision}` : APP_VERSION;

export function AboutVersionTitle() {
  const gt = useGT();
  const messages = useMessages();
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy version`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });

  return (
    <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span>
        <T>Version</T>
      </span>
      <code className="min-w-0 text-2xs font-medium [--inline-button-text-align:start] [--inline-button-white-space:normal]">
        <SharedTooltipTrigger
          render={
            <InlineButton
              tone="muted"
              aria-label={gt`Copy version ${{ version: displayVersion }}`}
              onClick={() => copyToClipboard(displayVersion, undefined)}
            >
              <span className="wrap-anywhere">{displayVersion}</span>
            </InlineButton>
          }
          label={
            <>
              <T>Copy version</T>
            </>
          }
        />
      </code>
    </span>
  );
}
