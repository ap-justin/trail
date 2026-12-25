import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ActorAvatar, BotTitle } from "@/components/actor";
import { SkeletonBlock } from "@/components/states";
import { StatusIcon, statusLabel } from "@/components/status";
import { type TagSource, useTagSource } from "@/components/tag-source";
import { KeyText } from "@/components/text";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type {
  WebActorView,
  WebItemLinkView,
  WebTagBotsView,
} from "@/lib/api-types";
import {
  botsMatching,
  itemStarts,
  movedBy,
  pastTag,
  startsKey,
  tagStart,
} from "@/lib/tag-query";
import {
  keyboardSettled,
  scrollFieldDown,
  useFieldAboveKeyboard,
  useTagListPlace,
} from "@/lib/use-tag-list-place";
import { cn } from "@/lib/utils";

/** An answer that takes longer than this shows skeleton rows meanwhile. */
const SLOW_MS = 200;
/** How long after the last letter a screen reader hears what the list holds. */
const SAY_MS = 500;

const noBots: WebTagBotsView = { bots: [], productKeys: [] };

type Row =
  | { id: string; text: string; bot: WebActorView }
  | { id: string; text: string; item: WebItemLinkView };

/** The last answer for an @: the items for `typed`, or that reading them failed. */
type Answer = { typed: string; items: WebItemLinkView[]; failed: boolean };

/** The @ being typed after. */
type Tagging = {
  /** Where the @ is in the text. */
  start: number;
  /** The text from the @ to the cursor. */
  typed: string;
  answer: Answer | null;
  /** The start of `typed` that was answered with no rows, while none have come up since. */
  empty: string | null;
  /** The row the highlight was moved to; null while it is on the first that can be picked. */
  marked: string | null;
  /** Fading out: there to be seen, and nothing else. */
  leaving: boolean;
};

const sum = (count: number, noun: string) =>
  count === 0 ? [] : `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * Replaces `start` to `end` of the field with `text` as typing would, so the browser's own
 * undo takes it back in one step and React sees the change.
 */
function typeOver(
  field: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string,
) {
  field.focus();
  field.setSelectionRange(start, end);
  // deprecated and without a successor: nothing else writes to a field's undo history
  if (document.execCommand?.("insertText", false, text)) return;
  field.setRangeText(text, start, end, "end");
  field.dispatchEvent(new InputEvent("input", { bubbles: true }));
}

/** The bots a comment on the item can tag, read as the field comes up and again on focus. */
function useTagBots(source: TagSource | null, itemKey: string) {
  const [read, setRead] = useState<WebTagBotsView | null>(null);
  const wanted = useRef("");
  const readBots = useEffectEvent(() => {
    if (!source) return;
    wanted.current = itemKey;
    source.bots(itemKey).then(
      (bots) => {
        if (wanted.current === itemKey) setRead(bots);
      },
      // the items are listed without them; the next focus, @ or Try again reads them again
      () => setRead((current) => current ?? noBots),
    );
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: another item has other bots
  useEffect(() => {
    readBots();
  }, [source, itemKey]);
  return [read, readBots] as const;
}

/**
 * A text field where an @ lists the bots and items to tag, for the comment box and the box
 * that answers an ask. Focus never leaves the field: the arrows move a highlight in the
 * list, and Enter, Tab or a press puts the tag in the text.
 */
export function TagField({
  itemKey,
  value,
  onValueChange,
  news,
  ref,
  ...props
}: {
  /** The item the text is about: bots that can open it are listed, the item itself never. */
  itemKey: string;
  value: string;
  onValueChange: (value: string) => void;
  /** What else a screen reader hears from the box the field is in, said in this field's live region. */
  news?: ReactNode;
  ref?: Ref<HTMLTextAreaElement>;
} & Pick<
  ComponentProps<typeof Textarea>,
  "id" | "className" | "bare" | "readOnly" | "aria-describedby" | "aria-invalid"
>) {
  const source = useTagSource();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => fieldRef.current as HTMLTextAreaElement, []);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const [botsRead, readBots] = useTagBots(source, itemKey);
  const [tagging, setTagging] = useState<Tagging | null>(null);
  /**
   * Where each @ is that has had its pick or its Escape, which typing on doesn't list again
   * while `text` still stands there: the picked name, or after an Escape the @ alone.
   */
  const done = useRef<{ at: number; text: string }[]>([]);

  const bots = botsRead ?? noBots;
  const { typed = "", answer = null } = tagging ?? {};
  // the text can change without the person: a comment that posts empties its box
  const current =
    tagging && (tagging.leaving || value.startsWith(`@${typed}`, tagging.start))
      ? tagging
      : null;
  const spaced = /\s/.test(typed);
  const found = (text: string, items: WebItemLinkView[]): Row[] => [
    ...botsMatching(text, bots).map((bot) => ({
      id: `${listId}-${bot.id}`,
      text: `@${bot.name} `,
      bot,
    })),
    ...items.map((item) => ({
      id: `${listId}-${item.key}`,
      text: `${item.key} `,
      item,
    })),
  ];
  const rows = found(typed, answer?.items ?? []);
  // items answered for other text stay drawn, but only those that match this text can be picked
  const pickable = rows.filter(
    (row) =>
      "bot" in row || answer?.typed === typed || itemStarts(typed, row.item),
  );
  // words after a space that match nothing are the comment going on: no need to ask about more
  const over =
    answer !== null &&
    !answer.failed &&
    /\s/.test(answer.typed) &&
    typed.startsWith(answer.typed) &&
    found(answer.typed, answer.items).length === 0;

  const asking = current && !current.leaving && !over ? typed : null;
  const start = current?.start;
  const [tries, setTries] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Try again, or a new @, asks again for the same text
  useEffect(() => {
    if (asking === null || !source) return;
    let late = false;
    const answered = (items: WebItemLinkView[], failed: boolean) => {
      if (late) return;
      setTagging((now) =>
        now && now.typed === asking
          ? { ...now, answer: { typed: asking, items, failed } }
          : now,
      );
    };
    source.items(itemKey, asking).then(
      (items) => answered(items, false),
      () => answered([], true),
    );
    return () => {
      late = true;
    };
  }, [source, itemKey, asking, start, tries]);

  const waiting = current !== null && (answer === null || botsRead === null);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [waiting]);

  const failed = answer?.failed ?? false;
  const none = rows.length === 0 && !waiting && !failed;
  let empty: string | null = null;
  if (rows.length === 0) {
    const before = tagging?.empty ?? null;
    if (before !== null && typed.startsWith(before)) empty = before;
    else if (none && answer?.typed === typed) empty = typed;
  }
  const shown =
    current !== null &&
    (rows.length > 0 ||
      // after a space with no match, and while rows may still come, there is nothing to say
      (!spaced && (waiting ? slow : failed || empty !== null)));
  const listed = shown && !current.leaving;
  const marked =
    pickable.find((row) => row.id === current?.marked) ?? pickable[0] ?? null;
  const mark = (row: Row) => {
    if (current && pickable.includes(row))
      setTagging({ ...current, marked: row.id });
  };

  const close = () =>
    setTagging(
      (now) => now && { ...now, leaving: true, marked: marked?.id ?? null },
    );
  const gone = () => setTagging((now) => (now?.leaving ? null : now));
  // the bots can arrive after a whole tag and more were typed
  const past = tagging !== null && !tagging.leaving && pastTag(typed, bots);
  // nothing on the page fades out for it
  useLayoutEffect(() => {
    if (past || (tagging?.leaving && !shown)) setTagging(null);
  }, [past, tagging, shown]);

  /** Follows the cursor. Only typing opens the list; moving about in the text can close it. */
  const look = (field: HTMLTextAreaElement, typing: boolean) => {
    if (!source) return;
    const { value: text, selectionStart: cursor, selectionEnd } = field;
    const at = cursor === selectionEnd ? tagStart(text, cursor) : null;
    const now = at === null ? "" : text.slice(at + 1, cursor);
    const open = tagging && !tagging.leaving ? tagging : null;
    if (
      at === null ||
      done.current.some((tag) => tag.at === at) ||
      (!typing && at !== open?.start) ||
      pastTag(now, bots)
    ) {
      if (open) close();
      return;
    }
    if (at === open?.start && now === open.typed) return;
    if (at !== open?.start && botsRead === noBots) readBots();
    setTagging({
      start: at,
      typed: now,
      answer: at === open?.start ? open.answer : null,
      empty: at === open?.start ? empty : null,
      marked: null,
      leaving: false,
    });
  };

  const change = (field: HTMLTextAreaElement, inputType: string) => {
    const { value: text, selectionStart: cursor } = field;
    const inserted = inputType.startsWith("insert");
    done.current = done.current
      .map((tag) => ({ ...tag, at: movedBy(tag.at, value, text, cursor) }))
      // gone with its text, or its @ typed over with a new one
      .filter(
        (tag) =>
          text.startsWith(tag.text, tag.at) &&
          !(inserted && tag.at === cursor - 1),
      );
    onValueChange(text);
    look(field, true);
  };

  const pick = (row: Row) => {
    const field = fieldRef.current;
    if (!field || !current || !pickable.includes(row)) return;
    const end = current.start + 1 + typed.length;
    done.current.push({
      at: current.start,
      text: "bot" in row ? `@${row.bot.name}` : "@",
    });
    close();
    // one space after the tag, the text's own when it has one
    typeOver(
      field,
      current.start,
      /[^\S\n]/.test(value[end] ?? "") ? end + 1 : end,
      row.text,
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 229: Safari ends a composition before the keydown that ended it
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (!listed || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      // the list alone closes, not a dialog around the field
      event.stopPropagation();
      done.current.push({ at: current.start, text: "@" });
      close();
      return;
    }
    if (marked === null || event.shiftKey) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step !== undefined) {
      const at = pickable.indexOf(marked) + step + pickable.length;
      mark(pickable[at % pickable.length] as Row);
    } else if (event.key === "Enter" || event.key === "Tab") {
      pick(marked);
    } else return;
    event.preventDefault();
  };

  useFieldAboveKeyboard(fieldRef);
  // a press that focuses the field ends before the page moves, or the pointer would select text
  const pressed = useRef(false);

  const botRows = rows.flatMap((row) => ("bot" in row ? row : []));
  const itemRows = rows.flatMap((row) => ("item" in row ? row : []));
  const summary = !listed
    ? ""
    : none
      ? "No results"
      : [
          sum(botRows.length, "bot"),
          sum(itemRows.length, "item"),
          failed ? "Couldn't search" : [],
        ]
          .flat()
          .join(", ");

  return (
    <>
      <Textarea
        {...props}
        ref={fieldRef}
        value={value}
        onChange={(event) =>
          change(
            event.currentTarget,
            (event.nativeEvent as InputEvent).inputType ?? "",
          )
        }
        onSelect={(event) => look(event.currentTarget, false)}
        onKeyDown={onKeyDown}
        onPointerDown={() => {
          pressed.current = document.activeElement !== fieldRef.current;
        }}
        onFocus={(event) => {
          readBots();
          // one that can't be typed in needs no room for a list
          if (!props.readOnly && !pressed.current && keyboardSettled())
            scrollFieldDown(event.currentTarget);
        }}
        onClick={(event) => {
          if (pressed.current && keyboardSettled())
            scrollFieldDown(event.currentTarget);
          pressed.current = false;
        }}
        onBlur={() => {
          pressed.current = false;
          close();
        }}
        aria-autocomplete={listed ? "list" : undefined}
        aria-controls={listed && rows.length > 0 ? listId : undefined}
        aria-activedescendant={listed ? marked?.id : undefined}
      />
      <Announcement text={summary} typed={typed} news={news} />
      {shown &&
        createPortal(
          <TagPanel
            listRef={listRef}
            fieldRef={fieldRef}
            leaving={current.leaving}
            onLeft={gone}
            fitsText={none}
          >
            {none ? (
              <div className="px-2 py-1">
                <p>No results</p>
                {!startsKey(typed, bots.productKeys) && (
                  <p className="text-xs text-muted-foreground">
                    Only bots that can open this item are listed.
                  </p>
                )}
              </div>
            ) : rows.length === 0 && failed ? null : (
              <div
                id={listId}
                role="listbox"
                aria-label="Bots and items"
                aria-busy={waiting || undefined}
                className="flex flex-col gap-1 lg:gap-2"
              >
                {botRows.length > 0 && (
                  // biome-ignore lint/a11y/useSemanticElements: a listbox's group, no fieldset
                  <div role="group" aria-label="Bots">
                    {botRows.map((row) => (
                      <Option
                        key={row.id}
                        id={row.id}
                        name={[row.bot.name, "bot", row.bot.title]
                          .filter(Boolean)
                          .join(", ")}
                        marked={row === marked}
                        pickable={pickable.includes(row)}
                        onMark={() => mark(row)}
                        onPick={() => pick(row)}
                        className="items-center"
                      >
                        <ActorAvatar
                          actor={row.bot}
                          size="xs"
                          className="size-5"
                        />
                        <span
                          data-row-text
                          className="min-w-0 truncate font-medium"
                        >
                          {row.bot.name}
                        </span>
                        <BotTitle actor={row.bot} />
                      </Option>
                    ))}
                  </div>
                )}
                {itemRows.length > 0 && (
                  // biome-ignore lint/a11y/useSemanticElements: a listbox's group, no fieldset
                  <div role="group" aria-label="Items">
                    {itemRows.map((row) => (
                      <Option
                        key={row.id}
                        id={row.id}
                        name={`${row.item.key}, ${statusLabel(row.item.status)}, ${row.item.title}`}
                        marked={row === marked}
                        pickable={pickable.includes(row)}
                        onMark={() => mark(row)}
                        onPick={() => pick(row)}
                        className="max-lg:py-3 max-lg:leading-5 lg:items-center"
                      >
                        <StatusIcon
                          status={row.item.status}
                          className="mx-0.75 max-lg:mt-0.75"
                        />
                        <KeyText className="min-w-12.75 max-lg:leading-5">
                          {row.item.key}
                        </KeyText>
                        <span
                          data-row-text
                          className="min-w-0 max-lg:line-clamp-2 max-lg:wrap-anywhere lg:truncate"
                        >
                          {row.item.title}
                        </span>
                      </Option>
                    ))}
                  </div>
                )}
                {waiting && slow && itemRows.length === 0 && <SkeletonRows />}
              </div>
            )}
            {failed && (
              <div className="flex items-center justify-between gap-2 py-1 pl-2">
                <p>Couldn't search</p>
                <Button
                  variant="outline"
                  size="sm"
                  // focus stays in the field; typing on tries again too
                  tabIndex={-1}
                  onClick={() => {
                    if (botsRead === noBots) readBots();
                    setTagging({ ...current, answer: null });
                    setTries((n) => n + 1);
                  }}
                >
                  Try again
                </Button>
              </div>
            )}
          </TagPanel>,
          document.body,
        )}
    </>
  );
}

/** The surface the list is drawn on, above the page and beside the field. */
function TagPanel({
  listRef,
  fieldRef,
  leaving,
  onLeft,
  fitsText,
  children,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  leaving: boolean;
  onLeft: () => void;
  /** As wide as its text, not as the field. */
  fitsText: boolean;
  children: React.ReactNode;
}) {
  const place = useTagListPlace(!leaving, fieldRef, listRef);
  const left = useEffectEvent(onLeft);
  useLayoutEffect(() => {
    if (!leaving) return;
    let stopped = false;
    // reduced motion, and a page that draws nothing, have no fade to wait for
    const fades = listRef.current?.getAnimations?.() ?? [];
    if (fades.length === 0) left();
    else
      void Promise.allSettled(fades.map((fade) => fade.finished)).then(() => {
        if (!stopped) left();
      });
    return () => {
      stopped = true;
    };
  }, [leaving, listRef]);
  return (
    <div
      className="pointer-events-none fixed z-50"
      style={
        place
          ? {
              left: place.left,
              width: place.width,
              top: place.edge,
              transform: place.above ? "translateY(-100%)" : undefined,
            }
          : { visibility: "hidden" }
      }
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: not a control; a press on it must not take focus from the field */}
      <div
        ref={listRef}
        data-slot="tag-list"
        data-closed={leaving || undefined}
        style={{ maxHeight: place?.maxHeight }}
        onMouseDown={(event) => event.preventDefault()}
        className={cn(
          "relative animate-in overflow-y-auto overscroll-contain rounded-xl bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 fade-in-0 zoom-in-95 motion-reduce:animate-none data-closed:animate-out data-closed:fade-out-0 data-closed:fill-mode-forwards motion-reduce:data-closed:animate-none",
          place?.above === false ? "origin-top" : "origin-bottom",
          fitsText && "w-fit max-w-full",
          !leaving && "pointer-events-auto",
        )}
      >
        {children}
      </div>
    </div>
  );
}

function Option({
  id,
  name,
  marked,
  pickable,
  onMark,
  onPick,
  className,
  children,
}: {
  id: string;
  /** What a screen reader says of the row. */
  name: string;
  marked: boolean;
  pickable: boolean;
  onMark: () => void;
  onPick: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = rowRef.current;
    const list = row?.closest<HTMLElement>('[data-slot="tag-list"]');
    if (!marked || !row || !list) return;
    // the list alone scrolls: `scrollIntoView` would take the page along
    const margin = Number.parseFloat(getComputedStyle(list).paddingTop) || 0;
    const top = row.offsetTop - margin;
    const bottom = row.offsetTop + row.offsetHeight + margin;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight;
  }, [marked]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the field has focus and picks the highlighted row on Enter
    // biome-ignore lint/a11y/useFocusableInteractive: the field has focus and names the highlighted row
    <div
      ref={rowRef}
      id={id}
      role="option"
      aria-label={name}
      aria-selected={marked}
      aria-disabled={!pickable || undefined}
      onClick={onPick}
      onPointerMove={(event) => {
        // the list scrolling under a pointer at rest moves no highlight
        if (event.pointerType === "touch" || marked) return;
        if (event.movementX === 0 && event.movementY === 0) return;
        onMark();
      }}
      className={cn(
        "flex min-h-11 cursor-default gap-2 rounded-md px-2 lg:min-h-8",
        marked && "bg-accent text-accent-foreground",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Four item rows still on their way. */
function SkeletonRows() {
  return (
    <div>
      {["w-3/5", "w-2/5", "w-1/2", "w-9/20"].map((width) => (
        <div
          key={width}
          className="flex min-h-11 items-center gap-2 px-2 lg:min-h-8"
        >
          <SkeletonBlock className="mx-0.75 size-3.5" />
          <SkeletonBlock className="w-12.75" />
          <SkeletonBlock className={width} />
        </div>
      ))}
    </div>
  );
}

/** Says what the list holds once typing rests, in a region that is always there. */
function Announcement({
  text,
  typed,
  news,
}: {
  text: string;
  typed: string;
  news: ReactNode;
}) {
  const [said, setSaid] = useState("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: each letter starts the wait again
  useEffect(() => {
    const timer = setTimeout(() => setSaid(text), text === "" ? 0 : SAY_MS);
    return () => clearTimeout(timer);
  }, [text, typed]);
  return (
    <p aria-live="polite" className="sr-only">
      {said === "" ? null : `${said} `}
      {news}
    </p>
  );
}
