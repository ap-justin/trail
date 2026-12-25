import { PreviewCard } from "@base-ui/react/preview-card";
import { useState } from "react";
import { AppLink, textLinkFocus } from "@/components/app-link";
import { StatusIcon, statusLabel } from "@/components/status";
import { KeyText } from "@/components/text";
import { paths } from "@/lib/paths";
import type { BotTagView, ItemTagView } from "@/lib/text-tags";
import { cn } from "@/lib/utils";

const underline =
  "underline decoration-current/38 decoration-1 underline-offset-3 transition-colors hover:decoration-current";

// a heading's weight is the tag's too
const medium = "font-medium [:is(h3,h4)_&]:font-semibold";

/** A bot named with an @, in its own spelling; a link to its page for whoever can open that. */
export function BotTag({ bot: { name, id } }: { bot: BotTagView }) {
  const ink = cn(medium, "text-bot");
  return id === null ? (
    <span className={ink}>@{name}</span>
  ) : (
    <AppLink href={paths.bot(id)} className={cn(textLinkFocus, underline, ink)}>
      @{name}
    </AppLink>
  );
}

/** How long the pointer rests on a tag before its card opens. */
const CARD_DELAY_MS = 400;
/** Time for the pointer to cross the gap to the card. */
const CARD_CLOSE_DELAY_MS = 100;

/**
 * An item named by its key: its status glyph, its key and what the text has room for of its
 * title, one link. A title cut or left out shows whole in a card, on hover or keyboard focus.
 */
export function ItemTag({ item }: { item: ItemTagView }) {
  const { key, title, status, shownTitle } = item;
  const [open, setOpen] = useState(false);
  const link = (
    <AppLink
      href={paths.issue(key)}
      aria-label={`${key}, ${statusLabel(status)}, ${title}`}
      className={cn(
        textLinkFocus,
        underline,
        "text-foreground [blockquote_&]:text-inherit",
      )}
    >
      {/* an underline skips the glyph, so it starts at the key */}
      <span className="whitespace-nowrap">
        <StatusIcon
          status={status}
          className="mr-1 inline align-[calc(var(--spacing)*-0.5)]"
        />
        <KeyText className={cn(medium, "text-foreground")}>{key}</KeyText>
      </span>
      {shownTitle !== null && ` ${shownTitle}`}
    </AppLink>
  );
  if (shownTitle === title) return link;
  return (
    <PreviewCard.Root
      open={open}
      onOpenChange={(next, { reason }) => {
        // focus has opened it already, without the pointer's delay
        if (!next || reason !== "trigger-focus") setOpen(next);
      }}
    >
      <PreviewCard.Trigger
        render={link}
        delay={CARD_DELAY_MS}
        closeDelay={CARD_CLOSE_DELAY_MS}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setOpen(true);
        }}
      />
      <PreviewCard.Portal>
        <PreviewCard.Positioner
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="isolate z-50"
        >
          <PreviewCard.Popup className="flex max-w-80 flex-col gap-1 rounded-xl bg-popover p-3 text-popover-foreground shadow-md ring-1 ring-foreground/10 transition-opacity duration-(--duration-menu) data-ending-style:opacity-0 data-ending-style:duration-80 data-starting-style:opacity-0">
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <StatusIcon status={status} />
              <KeyText>{key}</KeyText>
              {statusLabel(status)}
            </span>
            <span className="wrap-anywhere">{title}</span>
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
  );
}
