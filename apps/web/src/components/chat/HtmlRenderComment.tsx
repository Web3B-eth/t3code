import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { sketchCitationText } from "@t3tools/shared/assistantCitations";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import { MessageSquarePlusIcon, XIcon } from "lucide-react";
import { useRef, useState, type PointerEvent } from "react";

import { isElementOfAnyWindow } from "~/lib/ownerWindow";

import { isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import { Button } from "../ui/button";
import { Popover, PopoverPopup } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { AssistantCitationCommentTooLong } from "./AssistantCitationCommentEditor";

export interface HtmlCommentTarget {
  readonly threadKey: string;
  readonly appearance: "light" | "dark";
  /** Where the sketch is in the conversation, for the citation to lead back to. */
  readonly source: Pick<AssistantCitation, "environmentId" | "threadId" | "messageId">;
  /** Focuses the composer after the citation, unless a dialog still covers it. */
  readonly add: (threadKey: string, citation: AssistantCitation, focus: boolean) => boolean;
}

interface Point {
  x: number;
  y: number;
}

function position(event: PointerEvent<HTMLDivElement>) {
  const box = event.currentTarget;
  const bounds = box.getBoundingClientRect();
  const axis = (offset: number, length: number, size: number) =>
    Math.round(Math.max(0, Math.min(1, offset / length)) * size);
  return {
    x: axis(event.clientX - bounds.left, bounds.width, box.clientWidth),
    y: axis(event.clientY - bounds.top, bounds.height, box.clientHeight),
  };
}

function markFromDrag(start: Point, end: Point, zoom: number) {
  const width = Math.abs(end.x - start.x);
  const height = Math.abs(end.y - start.y);
  return Math.max(width, height) * zoom < 4
    ? { ...start, width: 0, height: 0 }
    : {
        x: Math.min(start.x, end.x),
        y: Math.min(start.y, end.y),
        width: Math.max(1, width),
        height: Math.max(1, height),
      };
}

export type CommentMark = ReturnType<typeof markFromDrag>;

interface CommentProps {
  htmlRender: HtmlRenderReference;
  commentTarget?: HtmlCommentTarget | undefined;
}

export function useHtmlRenderComment(
  { htmlRender, commentTarget }: CommentProps,
  width: number,
  height: number,
  zoom?: number,
) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [revision, setRevision] = useState(0);
  const active = open && commentTarget !== undefined;
  const cancel = () => {
    setOpen(false);
    setNote("");
  };
  // Only user input outside the frame and its portaled editor ends inline mode.
  // The composer can take focus programmatically while the sketch is still in use.
  const watchInline = (container: HTMLDivElement) => {
    const { ownerDocument } = container;
    const onLeave = (event: Event) => {
      const target = event.target;
      if (
        isElementOfAnyWindow(target) &&
        !container.contains(target) &&
        !target.closest("[data-html-comment-editor]")
      ) {
        setOpen(false);
      }
    };
    ownerDocument.addEventListener("pointerdown", onLeave, true);
    ownerDocument.addEventListener("keydown", onLeave, true);
    return () => {
      ownerDocument.removeEventListener("pointerdown", onLeave, true);
      ownerDocument.removeEventListener("keydown", onLeave, true);
    };
  };
  const label = active ? gt`Cancel` : gt({ context: "verb, submit button" })`Comment`;
  const button = commentTarget && (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          aria-label={label}
          size={zoom === undefined ? "icon-xs" : "sm"}
          variant={zoom === undefined ? "glass" : "overlay"}
          onClick={active ? cancel : () => setOpen(true)}
        />
      }
    >
      {active ? <XIcon /> : <MessageSquarePlusIcon />}
      {zoom === undefined ? null : label}
    </SharedTooltipTrigger>
  );
  return {
    active,
    cancel,
    button,
    watchInline: active ? watchInline : undefined,
    onLoad: active ? () => setRevision((value) => value + 1) : undefined,
    // A reflow or navigation invalidates the coordinates, but keep the text for reselection.
    overlay: active && (
      <HtmlCommentOverlay
        key={JSON.stringify([width, height, zoom, revision, commentTarget.appearance])}
        zoom={zoom ?? 1}
        inline={zoom === undefined}
        htmlRender={htmlRender}
        target={commentTarget}
        note={note}
        onChange={setNote}
        onCancel={cancel}
      />
    ),
  };
}

function focusSurface(element: HTMLDivElement | null) {
  element?.focus({ preventScroll: true });
}

function HtmlCommentOverlay({
  htmlRender: { title, attachmentId },
  target,
  inline,
  ...props
}: {
  zoom: number;
  inline: boolean;
  htmlRender: HtmlRenderReference;
  target: HtmlCommentTarget;
  note: string;
  onChange: (text: string) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  return (
    <CommentOverlay
      {...props}
      onAdd={(comment, area, frame) => {
        const text = sketchCitationText({
          title,
          attachmentId,
          appearance: target.appearance,
          frame,
          area,
        });
        const citation: AssistantCitation = {
          version: 1,
          ...target.source,
          text,
          start: 0,
          end: text.length,
          prefix: "",
          suffix: "",
          comment,
        };
        return target.add(target.threadKey, citation, inline)
          ? null
          : gt`The composer is busy; try again once it is ready.`;
      }}
    />
  );
}

/** Marks a spot or an area on whatever it covers, then asks for a note about it. */
export function CommentOverlay(props: {
  zoom: number;
  note: string;
  onChange: (text: string) => void;
  onCancel: () => void;
  /** Returns why the comment could not be added, or null once it was. */
  onAdd: (
    comment: string,
    mark: CommentMark,
    frame: { readonly width: number; readonly height: number },
  ) => string | null | Promise<string | null>;
}) {
  const gt = useGT();
  const anchor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState<{
    start: Point;
    end: Point;
    pointerId: number | null;
    width: number;
    height: number;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const mark = selection && markFromDrag(selection.start, selection.end, props.zoom);
  const comment = props.note.trim();
  const tooLong = comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  const update = (event: PointerEvent<HTMLDivElement>, finished: boolean) => {
    if (event.pointerId !== selection?.pointerId) return;
    setSelection({
      ...selection,
      end: position(event),
      pointerId: finished ? null : event.pointerId,
    });
  };
  const discardDrag = (event: PointerEvent<HTMLDivElement>) => {
    const id = event.pointerId;
    setSelection((current) => (current?.pointerId === id ? null : current));
  };
  const add = async () => {
    if (!mark || !selection || !comment || tooLong || adding) return;
    setAdding(true);
    const reason = await props.onAdd(comment, mark, selection);
    if (reason === null) {
      props.onCancel();
      return;
    }
    setAdding(false);
    setFailure(reason);
  };
  const hint = gt`Click to pin or drag to mark an area`;
  return (
    <div
      data-keybinding-capture
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        props.onCancel();
      }}
    >
      <div
        ref={focusSurface}
        tabIndex={-1}
        role="group"
        aria-label={hint}
        className="pointer-events-auto absolute inset-0 cursor-crosshair touch-none select-none overflow-clip ring-2 ring-inset ring-info/70 outline-none"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0 || adding) return;
          event.preventDefault();
          const box = event.currentTarget;
          focusSurface(box);
          box.setPointerCapture(event.pointerId);
          const start = position(event);
          setSelection({
            start,
            end: start,
            pointerId: event.pointerId,
            width: box.clientWidth,
            height: box.clientHeight,
          });
          setFailure(null);
        }}
        onPointerMove={(event) => update(event, false)}
        onPointerUp={(event) => update(event, true)}
        onPointerCancel={discardDrag}
        onLostPointerCapture={discardDrag}
      >
        {selection && mark ? (
          <div
            ref={anchor}
            className={
              mark.width
                ? "pointer-events-none absolute rounded-sm bg-info/15 ring-2 ring-info outline outline-white"
                : "pointer-events-none absolute size-3 -translate-1/2 rounded-full bg-info shadow-md ring-2 ring-white"
            }
            style={{
              // Relative, so the mark stays put when its surface is resized.
              left: `${(mark.x / selection.width) * 100}%`,
              top: `${(mark.y / selection.height) * 100}%`,
              ...(mark.width
                ? {
                    width: `${(mark.width / selection.width) * 100}%`,
                    height: `${(mark.height / selection.height) * 100}%`,
                  }
                : {}),
            }}
          />
        ) : (
          <span
            style={{ zoom: 1 / props.zoom }}
            className="pointer-events-none sticky top-2 mx-auto block w-fit max-w-[70%] rounded-full bg-black/80 px-3 py-1 text-center text-xs text-white"
          >
            {hint}
          </span>
        )}
      </div>
      {selection?.pointerId === null && (
        <Popover
          open
          onOpenChange={(open, details) => {
            if (!open && details.reason === "escape-key" && !details.event.isComposing)
              props.onCancel();
          }}
        >
          <PopoverPopup
            data-html-comment-editor
            data-keybinding-capture
            anchor={anchor}
            width="md"
            padding="compact"
            sideOffset={10}
            initialFocus={input}
            finalFocus={false}
          >
            <Textarea
              ref={input}
              size="sm"
              rows={2}
              readOnly={adding}
              aria-invalid={tooLong || undefined}
              aria-label={gt`Add a comment`}
              placeholder={gt`Add a comment…`}
              dir="auto"
              value={props.note}
              onChange={(event) => props.onChange(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  !event.nativeEvent.isComposing &&
                  isCommentSubmitShortcut(event, props.note, false)
                ) {
                  event.preventDefault();
                  void add();
                }
              }}
            />
            {failure && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {failure}
              </p>
            )}
            {tooLong && <AssistantCitationCommentTooLong />}
            <div className="mt-2 flex justify-end gap-2">
              <Button
                size="xs"
                variant="ghost"
                disabled={adding}
                onClick={props.onCancel}
              >{gt`Cancel`}</Button>
              <Button
                size="xs"
                disabled={!comment || tooLong || adding}
                onClick={() => void add()}
              >{gt`Add to chat`}</Button>
            </div>
          </PopoverPopup>
        </Popover>
      )}
    </div>
  );
}
