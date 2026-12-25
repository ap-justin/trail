import { PaperclipIcon } from "lucide-react";
import {
  type ClipboardEvent,
  type FormEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { DropHint } from "@/components/drop-hint";
import { FileTray } from "@/components/file-tray";
import { TagField } from "@/components/tag-field";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  isMoving,
  type Tray,
  type TrayRow,
  trayNews,
  trayState,
} from "@/lib/comment-files";
import { useFileDrop } from "@/lib/use-file-drop";
import { useSpoken } from "@/lib/use-spoken";
import { cn } from "@/lib/utils";

/** What the box posts: text, uploaded files, or both. */
export type NewComment = {
  /** Trimmed; empty for files alone. */
  body: string;
  /** In the order to show them. */
  fileIds: string[];
};

export type CommentBoxProps = {
  itemKey: string;
  /** Who a comment will be credited to. */
  viewer: { name: string };
  /** Post a comment; the box clears once `pending` falls with no `error`. */
  onComment: (comment: NewComment) => void;
  pending: boolean;
  /** Why the last comment didn't post; null when it did. */
  error: ReactNode;
  /** The files being added; null where files can't be. */
  tray: Tray | null;
};

const noRows: readonly TrayRow[] = [];
const useRows = (tray: Tray | null) =>
  useSyncExternalStore(
    tray?.subscribe ?? (() => () => {}),
    tray?.rows ?? (() => noRows),
  );

/**
 * The files of a paste, unless it brings text of its own: a copied spreadsheet cell comes
 * with a picture of itself. The name of a copied file, which some systems add, is no such text.
 */
function pastedFiles(clipboard: DataTransfer): File[] {
  const pasted = [...clipboard.files];
  const text = clipboard.getData("text/plain").trim();
  const names = pasted.map((file) => file.name).join("\n");
  return text === "" || text === names ? pasted : [];
}

/** Why Comment is off, or what it waits for; null when there is nothing to say. */
function reasonFor({
  waiting,
  pending,
  empty,
  canAddFiles,
  uploading,
  failed,
}: {
  waiting: boolean;
  pending: boolean;
  empty: boolean;
  canAddFiles: boolean;
  uploading: number;
  failed: number;
}): string | null {
  if (waiting) {
    return uploading > 1
      ? `Posts when ${uploading} uploads finish`
      : "Posts when the upload finishes";
  }
  if (pending) return null;
  if (failed > 0) {
    return `Retry or remove the failed ${failed === 1 ? "file" : "files"} to post it`;
  }
  if (!empty) return null;
  return canAddFiles
    ? "Write something or add a file to post it"
    : "Write something to post it";
}

/** Where a person comments on an item: its text, with an @ list, and the files that go with it. */
export function CommentBox({
  itemKey,
  viewer,
  onComment,
  pending,
  error,
  tray,
}: CommentBoxProps) {
  const [body, setBody] = useState("");
  /** Comment was pressed again since `error`, and its post has yet to start. */
  const [errorIsOld, setErrorIsOld] = useState(false);
  const shownError = errorIsOld ? null : error;
  const [wasPending, setWasPending] = useState(pending);
  if (pending !== wasPending) {
    setWasPending(pending);
    // the comment landed: it is in the timeline now, so the box starts over
    if (!pending && !error) setBody("");
    if (pending) setErrorIsOld(false);
  }
  const rows = useRows(tray);
  const { hasFiles, failed, uploading, fileIds } = trayState(rows);
  /** Comment was pressed while these were uploading, and posts once they are there. */
  const [awaited, setAwaited] = useState<readonly string[] | null>(null);
  const waiting = awaited !== null;
  const busy = waiting || pending;

  const fieldId = useId();
  const errorId = useId();
  const reasonId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);

  const text = body.trim();
  const empty = text === "" && !hasFiles;
  const held = !busy && (empty || failed > 0);
  const reason = reasonFor({
    waiting,
    pending,
    empty,
    canAddFiles: tray !== null,
    uploading,
    failed,
  });

  const post = () => onComment({ body: text, fileIds });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (held || busy) return;
    if (uploading === 0) {
      post();
      return;
    }
    setAwaited(rows.filter(isMoving).map(({ id }) => id));
    setErrorIsOld(true);
  };
  const settle = useEffectEvent(() => {
    if (awaited === null) return;
    // a file taken out is no longer waited for; one that failed or was refused stops the post
    const stopped = rows.some(
      (row) =>
        awaited.includes(row.id) && !isMoving(row) && row.kind !== "ready",
    );
    if (!stopped && uploading > 0) return;
    setAwaited(null);
    if (!stopped && !empty) post();
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: looks again at each change of the tray
  useEffect(() => settle(), [rows, awaited]);

  const [spoken, say] = useSpoken();
  const heard = useRef(rows);
  useEffect(() => {
    say(...trayNews(heard.current, rows));
    heard.current = rows;
  }, [rows, say]);
  const waitingFor = waiting ? reason : null;
  useEffect(() => {
    if (waitingFor !== null) say(waitingFor);
  }, [waitingFor, say]);
  const hadPending = useRef(pending);
  useEffect(() => {
    if (hadPending.current && !pending && !error) say("Comment posted");
    hadPending.current = pending;
  }, [pending, error, say]);

  const paste = (event: ClipboardEvent) => {
    if (!tray || busy) return;
    const files = pastedFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    tray.add(files.map((file) => ({ file })));
  };

  const sheet = () =>
    formRef.current?.closest<HTMLElement>("[data-slot=sheet]") ?? null;
  const dragging = useFileDrop({
    on: tray !== null,
    accepting: !busy,
    zone: sheet,
    onDrop: (files) => {
      flushSync(() => tray?.add(files));
      fieldRef.current?.focus({ preventScroll: true });
      formRef.current?.scrollIntoView({ block: "nearest" });
    },
  });

  return (
    <form
      ref={formRef}
      onSubmit={submit}
      onPaste={paste}
      className="mt-10 flex flex-col"
    >
      <label htmlFor={fieldId} className="mb-1.5 font-medium">
        Comment
      </label>
      {/* the border and the focus ring go around the text and the strip under it */}
      <div
        ref={boxRef}
        data-tag-box
        className="relative flex min-h-21 flex-col rounded-lg border border-input transition-colors has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-ring has-aria-invalid:border-destructive dark:bg-input/30 dark:has-aria-invalid:border-destructive/50"
      >
        <TagField
          itemKey={itemKey}
          ref={fieldRef}
          id={fieldId}
          value={body}
          onValueChange={setBody}
          readOnly={busy}
          aria-describedby={errorId}
          aria-invalid={shownError ? true : undefined}
          news={spoken.map(({ id, text }) => <span key={id}>{text}. </span>)}
          bare
          className={cn("flex-1 resize-none text-sm", tray && "pb-0")}
        />
        {tray && (
          // biome-ignore lint/a11y/noStaticElementInteractions: the field's own empty foot; a press on it goes to the field
          <div
            className="h-9 cursor-text"
            onMouseDown={(event) => {
              if (event.target !== event.currentTarget) return;
              event.preventDefault();
              fieldRef.current?.focus();
            }}
          >
            {!busy && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Add files"
                    />
                  }
                  onClick={() => pickerRef.current?.click()}
                  className="absolute bottom-0 left-0 items-end justify-start p-2.5 text-muted-foreground hover:bg-transparent lg:bottom-0.75 lg:left-0.75 lg:items-center lg:justify-center lg:p-0 dark:hover:bg-transparent"
                >
                  <PaperclipIcon aria-hidden="true" className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent>Add files</TooltipContent>
              </Tooltip>
            )}
            <input
              ref={pickerRef}
              type="file"
              multiple
              hidden
              onChange={({ currentTarget: picker }) => {
                tray.add([...(picker.files ?? [])].map((file) => ({ file })));
                // or picking the same file again would say nothing
                picker.value = "";
              }}
            />
          </div>
        )}
        {tray && <DropHint on={dragging} boxRef={boxRef} sheet={sheet} />}
      </div>
      {tray && (
        <FileTray
          rows={rows}
          waiting={busy}
          onRemove={tray.remove}
          onRetry={tray.retry}
          fieldRef={fieldRef}
        />
      )}
      <p id={errorId} role="status" className="mt-1 text-xs text-destructive">
        {shownError}
      </p>
      {/* below lg the reason runs on in the same sentence and the button takes its own row */}
      <div className="mt-1 text-muted-foreground lg:flex lg:flex-wrap lg:items-center lg:gap-x-2.5 lg:gap-y-2">
        <p className="min-w-0 flex-1 max-lg:inline">
          Commenting as{" "}
          <span className="wrap-anywhere font-medium text-foreground">
            {viewer.name}
          </span>
          . Markdown works.
        </p>{" "}
        {reason && (
          <p id={reasonId} className="max-lg:inline lg:text-xs">
            {reason}
          </p>
        )}
        {/* aria-disabled, not disabled: the button keeps focus and its reason stays announced */}
        <Button
          type="submit"
          aria-disabled={held || undefined}
          aria-describedby={reason ? reasonId : undefined}
          aria-busy={busy || undefined}
          className="max-lg:mt-3 max-lg:flex max-lg:w-full"
        >
          {busy ? "Commenting…" : "Comment"}
        </Button>
      </div>
    </form>
  );
}
