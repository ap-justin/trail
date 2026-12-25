import type {
  WebActorView,
  WebItemLinkView,
  WebTagBotsView,
} from "@/lib/api-types";
import { botMentions, foldAscii, itemRefs } from "../../shared/tags";

/** The most the server reads of what follows an @. */
const TYPED_MAX = 200;
const BOTS_MAX = 5;

/**
 * Where the @ the cursor is typing after stands in `text`: the nearest one on its line that
 * starts the text or a word, or follows an opening bracket. Null when there is none, so an
 * address like a@b.c starts nothing.
 */
export function tagStart(text: string, cursor: number): number | null {
  for (
    let at = cursor - 1;
    at >= 0 && at >= cursor - 1 - TYPED_MAX && text[at] !== "\n";
    at--
  ) {
    if (text[at] !== "@") continue;
    if (at > 0 && !/[\s\p{Ps}]/u.test(text[at - 1] as string)) continue;
    // nothing starts with a space, so an @ alone is only an @
    return at + 1 < cursor && /\s/.test(text[at + 1] as string) ? null : at;
  }
  return null;
}

/** Where the character at `at` in `before` is once an edit left `after` with the cursor at `cursor`. */
export function movedBy(
  at: number,
  before: string,
  after: string,
  cursor: number,
): number {
  // an edit leaves the cursor at its end, so what follows the cursor was there before it
  const editEnd = before.length - (after.length - cursor);
  return at >= editEnd ? at + after.length - before.length : at;
}

/** Whether `typed` is a product's key, in any case. */
const isProductKey = (typed: string, productKeys: readonly string[]) =>
  productKeys.includes(typed.toUpperCase());

/** Whether `typed` starts an item's key, so only an item was looked for. */
export function startsKey(
  typed: string,
  productKeys: readonly string[],
): boolean {
  const [, prefix, digits] = /^([a-z0-9]{2,10})(-\d*)?$/i.exec(typed) ?? [];
  return (
    prefix !== undefined &&
    (digits !== undefined || isProductKey(prefix, productKeys))
  );
}

/**
 * The bots to list for `typed`, of `bots` in the order a bare @ lists them: the one called
 * exactly that, those whose name starts with it, then those whose name contains it. For the
 * start of an item's key only the first, which could be reached no other way.
 */
export function botsMatching(
  typed: string,
  { bots, productKeys }: WebTagBotsView,
): WebActorView[] {
  const text = typed.toLowerCase();
  const [prefix = ""] = typed.split("-");
  const keyed =
    startsKey(typed, productKeys) && isProductKey(prefix, productKeys);
  const named = (test: (name: string) => boolean) =>
    bots.filter(({ name }) => test(name.toLowerCase()));
  const exact = named((name) => name === text);
  const found = keyed
    ? exact
    : [
        ...exact,
        ...named((name) => name.startsWith(text) && name !== text),
        ...named((name) => !name.startsWith(text) && name.includes(text)),
      ];
  return found.slice(0, BOTS_MAX);
}

/**
 * Whether `typed` starts the item's key or a word of its title, as `keyStarts` and
 * `titleWordStarts` in src/server/service/item-search.ts have it. The server also finds an
 * item by a former or source key, which can't be told from here. A whole key matches only the
 * item it names, so TRL-14 can't pick TRL-145 before the server has answered for it.
 */
export function itemStarts(
  typed: string,
  { key, title }: Pick<WebItemLinkView, "key" | "title">,
): boolean {
  const text = foldAscii(typed);
  if (/^[a-z0-9]{2,10}-\d+$/.test(text)) return foldAscii(key) === text;
  if (foldAscii(key).startsWith(text)) return true;
  const words = foldAscii(title);
  for (
    let at = words.indexOf(text);
    at >= 0;
    at = words.indexOf(text, at + 1)
  ) {
    if (at === 0 || !/[a-z0-9\u00c0-\u1fff]/.test(words[at - 1] as string))
      return true;
  }
  return false;
}

/**
 * Whether `typed` goes on past a tag typed out in full, a bot's name or an item's key, and
 * starts no longer name: "Scout." or "TRL-12 and".
 */
export function pastTag(
  typed: string,
  { bots, productKeys }: WebTagBotsView,
): boolean {
  const text = `@${typed}`;
  const keyed = itemRefs(text).filter(({ ref }) =>
    isProductKey(ref.slice(0, ref.indexOf("-")), productKeys),
  );
  const start = foldAscii(typed);
  return (
    [...botMentions(text, bots), ...keyed].some(
      (tag) => tag.start === 0 && tag.end < text.length,
    ) && !bots.some(({ name }) => foldAscii(name).startsWith(start))
  );
}
