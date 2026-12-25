/** `text` on one line, cut at `max` characters, its "…" included. */
export function oneLine(text: string, max: number): string {
  // by code point, so a cut never leaves half a surrogate pair
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length <= max
    ? chars.join("")
    : `${chars.slice(0, max - 1).join("")}…`;
}
