import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import { MessageCircleDashedIcon } from "lucide-react";
import { useState } from "react";

import { useThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Header status for a temporary thread, with the way to keep it. */
export function TemporaryThreadIndicator({
  threadRef,
  canOperate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
}) {
  const shell = useThreadShell(threadRef);
  const setTemporary = useOrchestrationCommand(threadEnvironment.setTemporary, {
    label: "keep thread",
  });
  const [keeping, setKeeping] = useState(false);
  if (shell?.temporary !== true) return null;
  // A side chat or subagent goes when its parent does, whatever its own setting says.
  const belongsToParent =
    shell.lineage.sideChat === true || shell.lineage.relationshipToParent === "subagent";
  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
      <SharedTooltipTrigger
        render={<span className="inline-flex items-center gap-1" />}
        label={
          belongsToParent ? (
            <T>Settling the thread this belongs to deletes it</T>
          ) : (
            <T>Settling this thread deletes it</T>
          )
        }
      >
        <MessageCircleDashedIcon aria-hidden className="size-3.5" />
        <T context="status of a thread that settling deletes">Temporary</T>
      </SharedTooltipTrigger>
      {canOperate && !belongsToParent ? (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={keeping}
          onClick={async () => {
            setKeeping(true);
            await setTemporary({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, enabled: false },
            });
            setKeeping(false);
          }}
        >
          <T>Keep thread</T>
        </Button>
      ) : null}
    </div>
  );
}
