import { MessageCircleDashedIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { ComposerControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Whether the new thread is temporary: settling it deletes it. */
export function ComposerContextTemporary(props: {
  pressed: boolean;
  supported: boolean;
  onPressedChange: (pressed: boolean) => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <ComposerControl
          size="xs"
          className="min-w-0 shrink-0"
          aria-label={gt`Temporary thread`}
          aria-pressed={props.pressed}
          data-composer-context-control
          onClick={() => props.onPressedChange(!props.pressed)}
        />
      }
      label={
        !props.supported ? (
          <T>This provider has no temporary threads. Turn this off to send.</T>
        ) : props.pressed ? (
          <T>Settling this thread deletes it</T>
        ) : (
          <T>Delete this thread when it settles</T>
        )
      }
    >
      <MessageCircleDashedIcon aria-hidden="true" className="size-3" />
      <ComposerContextLabel>
        <T context="switch that makes a new thread temporary">Temporary</T>
      </ComposerContextLabel>
    </SharedTooltipTrigger>
  );
}
