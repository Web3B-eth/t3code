import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { isHeicImage } from "@t3tools/shared/image";
import { useGT } from "gt-react";
import { MousePointerClickIcon } from "lucide-react";
import { use, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { readFileAsDataUrl } from "~/lib/imageCompression";
import { randomUUID } from "~/lib/utils";

import { type MediaActionSource, useMediaActions } from "../media/MediaActions";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { CommentOverlay, type CommentMark } from "./HtmlRenderComment";
import { flattenAnnotatedImage, STROKE_SCREEN_WIDTH } from "./ImageAnnotationOverlay";
import { ZoomableImageNaturalSize } from "./ZoomableImage";

/**
 * Adds the comment and its marked-up copy to the draft; false when the composer can't take it.
 * It claims the draft before marking the image, so a comment stays in the thread it was made in.
 */
export type AddImageComment = (
  annotation: PreviewAnnotationPayload,
  markImage: () => Promise<File>,
) => Promise<boolean>;

const MARK_COLOR = "#ef4444";
const MARK_OUTLINE = "#ffffff";
const PIN_SCREEN_RADIUS = 14;

interface CommentedImage {
  /** Which gallery image this is; it can finish loading after the reader moved on. */
  readonly key: string | null;
  readonly file: File;
  /** The bytes being marked. The file on disk can change while its preview is open. */
  readonly src: string;
}

function markPath({ x, y, width, height }: CommentMark, scale: number): string {
  if (width > 0) return `M${x} ${y}h${width}v${height}h${-width}z`;
  const radius = PIN_SCREEN_RADIUS * scale;
  return `M${x} ${y}h0M${x - radius} ${y}a${radius} ${radius} 0 1 0 ${radius * 2} 0a${radius} ${radius} 0 1 0 ${-radius * 2} 0`;
}

function sourceLocation({ reference, name }: MediaActionSource): string {
  if (reference?.kind === "file") return reference.path;
  return reference && /^https?:/i.test(reference.url) ? reference.url : name;
}

export function useImageComment({
  source,
  mimeType,
  unavailable,
  onAdd,
}: {
  readonly source: MediaActionSource;
  readonly mimeType: string | undefined;
  readonly unavailable: boolean;
  readonly onAdd: AddImageComment | undefined;
}) {
  const gt = useGT();
  const { readAttachmentFile, canReadMedia } = useMediaActions(source);
  const [loaded, setLoaded] = useState<CommentedImage | null>(null);
  const image = loaded?.key === source.src ? loaded : null;
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState("");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const addingRef = useRef(false);
  const cancel = () => {
    // The comment is already on its way into the draft.
    if (addingRef.current) return;
    // The note editor must be gone first, or focus falls behind the viewer.
    flushSync(() => {
      setLoaded(null);
      setNote("");
    });
    buttonRef.current?.focus({ preventScroll: true });
  };
  const start = async () => {
    setLoading(true);
    const result = await readAttachmentFile()
      .then(async (file) => {
        // Only an image the browser can decode can carry a mark.
        (await createImageBitmap(file)).close();
        return { key: source.src, file, src: await readFileAsDataUrl(file) };
      })
      .catch(() => null);
    setLoading(false);
    if (result) setLoaded(result);
    else {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The attachment is unavailable.`,
      });
    }
  };
  const supported =
    onAdd !== undefined &&
    source.kind === "image" &&
    mimeType !== "image/svg+xml" &&
    !isHeicImage({ name: source.name, mimeType: mimeType ?? "" });
  const label = gt({ context: "verb, submit button" })`Comment`;
  const disabled = unavailable || !canReadMedia || loading;
  return {
    active: image !== null,
    cancel,
    src: image?.src,
    button: supported && (
      <SharedTooltipTrigger
        label={label}
        render={
          <Button
            ref={buttonRef}
            type="button"
            aria-label={label}
            aria-disabled={disabled}
            aria-pressed={image !== null}
            data-pressed={image ? "" : undefined}
            size="icon"
            variant="media-action"
            onClick={() => {
              if (image) cancel();
              else if (!disabled) void start();
            }}
          />
        }
      >
        <MousePointerClickIcon aria-hidden="true" />
      </SharedTooltipTrigger>
    ),
    overlay: image && onAdd && (
      <ImageCommentOverlay
        file={image.file}
        source={source}
        note={note}
        onChange={setNote}
        onCancel={cancel}
        onAdd={(...comment) => {
          addingRef.current = true;
          return onAdd(...comment).finally(() => {
            addingRef.current = false;
          });
        }}
      />
    ),
  };
}

function ImageCommentOverlay(props: {
  readonly file: File;
  readonly source: MediaActionSource;
  readonly note: string;
  readonly onChange: (note: string) => void;
  readonly onCancel: () => void;
  readonly onAdd: AddImageComment;
}) {
  const gt = useGT();
  const natural = use(ZoomableImageNaturalSize);
  return (
    <CommentOverlay
      zoom={1}
      note={props.note}
      onChange={props.onChange}
      onCancel={props.onCancel}
      onAdd={async (comment, mark, frame) => {
        const scaleX = natural.width / frame.width;
        const scaleY = natural.height / frame.height;
        const area = {
          x: Math.round(mark.x * scaleX),
          y: Math.round(mark.y * scaleY),
          width: Math.round(mark.width * scaleX),
          height: Math.round(mark.height * scaleY),
        };
        const id = randomUUID();
        const path = markPath(area, scaleX);
        const width = STROKE_SCREEN_WIDTH * scaleX;
        const stem = props.file.name.replace(/\.[^.]*$/, "").slice(0, 200);
        const markImage = async () => {
          const marked = await flattenAnnotatedImage(
            {
              file: props.file,
              // Each comment has its own copy, so the names must differ.
              name: `${stem}-comment-${id.slice(0, 8)}.png`,
              mimeType: "image/png",
            },
            [
              { kind: "arrow", id: 0, color: MARK_OUTLINE, width: width * 2, path },
              { kind: "arrow", id: 1, color: MARK_COLOR, width, path },
            ],
            natural,
          );
          if (!marked) throw new Error("The image could not be marked.");
          return marked;
        };
        const added = await props
          .onAdd(
            {
              id,
              pageUrl: sourceLocation(props.source),
              pageTitle: props.source.name,
              comment,
              elements: [],
              regions: [{ id: `${id}-region`, rect: area }],
              strokes: [],
              styleChanges: [],
              screenshot: {
                dataUrl: "",
                ...natural,
                cropRect: { x: 0, y: 0, ...natural },
              },
              createdAt: new Date().toISOString(),
            },
            markImage,
          )
          .catch(() => null);
        if (added === null) return gt`The attachment is unavailable.`;
        return added ? null : gt`The composer is busy; try again once it is ready.`;
      }}
    />
  );
}
