import { T, Var } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

export function TemporaryContinuationDialog(props: {
  readonly model: string;
  readonly grouped: boolean;
  readonly canContinue: boolean;
  readonly canCreateWorktree: boolean;
  readonly close: () => void;
  readonly stay: () => void;
  readonly start: (separate: boolean) => void;
}) {
  const [temporary, setTemporary] = useState(true);
  const [separate, setSeparate] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.close();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Continue with <Var>{props.model}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>Choose where the next message goes. Unsent drafts stay here.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            <label className="flex items-start gap-3">
              <input
                className="mt-1"
                type="radio"
                checked={temporary}
                onChange={() => setTemporary(true)}
              />
              <span>
                <strong>
                  <T>Continue in a temporary thread</T>
                </strong>
                <span className="mt-1 block text-muted-foreground">
                  <T>
                    Copy the conversation through the last response. New replies stay separate.
                    Settling deletes the temporary copy.
                  </T>
                </span>
                {props.grouped ? (
                  <span className="block text-muted-foreground">
                    <T>Both threads appear in the same group.</T>
                  </span>
                ) : null}
              </span>
            </label>
            {temporary ? (
              <div className="ml-6 space-y-2">
                {props.canCreateWorktree ? (
                  <label className="flex gap-2">
                    <input
                      type="checkbox"
                      checked={separate}
                      onChange={(e) => setSeparate(e.target.checked)}
                    />
                    <T>Use a new worktree from the current commit</T>
                  </label>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  {separate ? (
                    <T>Uncommitted changes stay here. A worktree does not restrict file access.</T>
                  ) : (
                    <T>Both threads can read and change files in the same workspace.</T>
                  )}
                </p>
                {!props.canContinue ? (
                  <p role="status">
                    <T>Finish a turn in the main conversation before continuing privately.</T>
                  </p>
                ) : null}
              </div>
            ) : null}
            <label className="flex items-start gap-3">
              <input
                type="radio"
                className="mt-1"
                checked={!temporary}
                onChange={() => setTemporary(false)}
              />
              <span>
                <strong>
                  <T>Continue in this thread</T>
                </strong>
                <span className="mt-1 block text-muted-foreground">
                  <T>Keep the full history, including new replies, in this ordinary thread.</T>
                </span>
              </span>
            </label>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={props.close}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={temporary && (!props.canContinue || (separate && !props.canCreateWorktree))}
            onClick={() => {
              props.close();
              if (temporary) props.start(separate);
              else props.stay();
            }}
          >
            <T>Continue</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
