/** `text` with A-Z lower-cased and nothing else changed, so positions in it are positions in `text`. */
export const foldAscii = (text: string) =>
  text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Where a tag stands in a text: `text.slice(start, end)`, its @ included. */
type Span = { start: number; end: number };

/** Nothing that makes the tag the tail of a longer word or an address stands before it. */
const startsWord = String.raw`(?<![\p{L}\p{M}\p{N}_.+@-])`;
/** Nothing that makes the tag the head of a longer word stands after it. */
const endsWord = String.raw`(?!\.?[\p{L}\p{M}\p{N}_-])`;

const atSign = new RegExp(`${startsWord}@`, "gu");
const wordEnd = new RegExp(endsWord, "uy");
const itemKey = new RegExp(
  `${startsWord}@?([A-Za-z0-9]{2,10}-[0-9]+)${endsWord}`,
  "gu",
);

/**
 * The bots `text` names with an @, in any case of A-Z. The longest name wins,
 * as a name can contain spaces or punctuation, or start with another bot's
 * name. A comment's notices read its raw text this way, so a name in code
 * counts there, while the page leaves one in code or a link as typed.
 */
export function botMentions<B extends { name: string }>(
  text: string,
  bots: readonly B[],
): (Span & { bot: B })[] {
  if (!text.includes("@")) return [];
  const byLength = bots
    .map((bot) => ({ bot, name: foldAscii(bot.name) }))
    .sort((a, b) => b.name.length - a.name.length);
  const folded = foldAscii(text);
  const mentions: (Span & { bot: B })[] = [];
  for (const { index: start } of folded.matchAll(atSign)) {
    const endOf = (name: string) => start + 1 + name.length;
    const found = byLength.find(({ name }) => {
      wordEnd.lastIndex = endOf(name);
      return folded.startsWith(name, start + 1) && wordEnd.test(folded);
    });
    if (found) mentions.push({ start, end: endOf(found.name), bot: found.bot });
  }
  return mentions;
}

/**
 * Where the path of an address or a file begins in a word, past the end when
 * it has none. Markdown links only the addresses it knows, so one like
 * trail.example/ORC-214 is still text.
 */
function pathStart(word: string): number {
  if (/^[^\p{L}\p{N}]*\//u.test(word)) return 0;
  const host = word.search(/[\p{L}\p{N}]\.[\p{L}\p{N}]|:\/\//u);
  const path = host < 0 ? -1 : word.indexOf("/", host);
  return path < 0 ? word.length : path;
}

/**
 * What `text` spells like an item's key (TRL-12, with an @ before it or not),
 * upper-cased as `ref`. Whether a key names an item, and one the reader can
 * open, is for the server to say.
 */
export function itemRefs(text: string): (Span & { ref: string })[] {
  const refs: (Span & { ref: string })[] = [];
  let wordStop = 0;
  let pathAt = 0;
  for (const match of text.matchAll(itemKey)) {
    const start = match.index;
    if (start >= wordStop) {
      // no key holds a space, so each word is read once however many keys it holds
      let from = start;
      while (from > wordStop && /\S/.test(text[from - 1] as string)) from--;
      const rest = text.slice(start).search(/\s/);
      wordStop = rest < 0 ? text.length : start + rest;
      pathAt = from + pathStart(text.slice(from, wordStop));
    }
    if (start < pathAt)
      refs.push({
        start,
        end: start + match[0].length,
        ref: (match[1] as string).toUpperCase(),
      });
  }
  return refs;
}
