import type { WebMentionsView } from "@/lib/api-types";
import { botMentions, itemRefs } from "../../shared/tags";

export type BotTagView = WebMentionsView["bots"][number];
export type ItemTagView = Omit<WebMentionsView["items"][number], "ref"> & {
  /** What the tag says of the title: nothing when the text said it before, or the page is the item's own. */
  shownTitle: string | null;
};

const TITLE_MAX = 48;

/**
 * `title` whole when it is at most 48 characters, else cut after the last word that fits, or
 * inside a first word too long to, with "…".
 */
export function cutTitle(title: string): string {
  const characters = [...title];
  if (characters.length <= TITLE_MAX) return title;
  const fits = characters.slice(0, TITLE_MAX).join("");
  const lastWordEnds = /\s/.test(characters[TITLE_MAX] as string)
    ? fits.length
    : fits.search(/\s\S*$/);
  const cut = lastWordEnds > 0 ? fits.slice(0, lastWordEnds) : fits;
  return `${cut.replace(/[\p{P}\s]+$/u, "") || cut}…`;
}

/** The parts of a parsed Markdown tree this reads; `raw` is HTML, which shows as the text it is. */
type TextNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: TextNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

/** The tags as elements of the tree, which `components` of the Markdown draws. */
export const botTagElement = "bot-tag";
export const itemTagElement = "item-tag";

/** What stays as typed: code, and a link's own words. */
const asTyped = new Set(["code", "pre", "a"]);

/**
 * How far around a piece of text to look. A mention's edges are the characters beside it in
 * the comment as written, where `_@Scout_` tells no bot, and Markdown has taken those out.
 */
const EDGE = 200;

/**
 * Turns what a parsed text names into tags: the bots named with an @, and the keys the server
 * says the viewer can open. Code and links are left as typed, and so is a key in an address.
 */
export function rehypeTags({
  source,
  mentions,
  ownKey,
}: {
  /** The Markdown the tree was parsed from. */
  source: string;
  mentions: WebMentionsView;
  /** The key of the item whose page this is. */
  ownKey: string;
}) {
  const itemByRef = new Map(mentions.items.map((item) => [item.ref, item]));

  return (tree: TextNode) => {
    const titled = new Set([ownKey]);

    const tagged = (node: TextNode): TextNode[] => {
      const text = node.value ?? "";
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      const before =
        from === undefined ? "" : source.slice(Math.max(0, from - EDGE), from);
      const after = to === undefined ? "" : source.slice(to, to + EDGE);
      const around = before + text + after;
      const found = [
        ...botMentions(around, mentions.bots).map(({ start, end, bot }) => ({
          start,
          end,
          element: (): TextNode => ({
            type: "element",
            tagName: botTagElement,
            properties: { bot },
            children: [],
          }),
        })),
        ...itemRefs(around).flatMap(({ start, end, ref }) => {
          const item = itemByRef.get(ref);
          if (!item) return [];
          return {
            start,
            end,
            element: (): TextNode => {
              const shownTitle = titled.has(item.key)
                ? null
                : cutTitle(item.title);
              titled.add(item.key);
              return {
                type: "element",
                tagName: itemTagElement,
                properties: { item: { ...item, shownTitle } },
                children: [],
              };
            },
          };
        }),
      ].sort((a, b) => a.start - b.start);

      const nodes: TextNode[] = [];
      let at = before.length;
      const words = (end: number) => {
        if (end > at)
          nodes.push({ type: "text", value: around.slice(at, end) });
      };
      for (const { start, end, element } of found) {
        // sorted keeps a bot before a key at the same place: a bot can be named like one
        if (start < at || end > before.length + text.length) continue;
        words(start);
        nodes.push(element());
        at = end;
      }
      if (nodes.length === 0) return [node];
      words(before.length + text.length);
      return nodes;
    };

    const visit = (parent: TextNode) => {
      if (asTyped.has(parent.tagName ?? "")) return;
      parent.children = parent.children?.flatMap((child) => {
        if (child.type === "text" || child.type === "raw") return tagged(child);
        visit(child);
        return [child];
      });
    };
    visit(tree);
  };
}
