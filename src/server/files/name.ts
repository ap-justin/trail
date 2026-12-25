/** The longest file name kept, in characters; a longer one loses the end of its stem, not an extension of up to 16. */
export const FILE_NAME_MAX = 200;

// control characters and line breaks, half surrogates, and the marks that reorder or hide
// text: with one of those, "fdp.exe" can read as "exe.pdf". The joiners in emoji and in
// Persian stay
const UNSAFE =
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu;

/** A file's name as trail keeps and shows it: its last path part, with nothing in it that changes how it reads. */
export function cleanFileName(sent: string): string {
  const name = (sent.split(/[/\\]/).at(-1) ?? "").replace(UNSAFE, "").trim();
  // "." and ".." are folders
  if (/^\.*$/.test(name)) return "file";
  const chars = [...name];
  if (chars.length <= FILE_NAME_MAX) return name;
  const extension = [...(/\.[^.\s]{1,16}$/u.exec(name)?.[0] ?? "")];
  return [
    ...chars.slice(0, FILE_NAME_MAX - extension.length),
    ...extension,
  ].join("");
}

/**
 * A Content-Disposition naming the file: `filename*` (RFC 6266) carries the
 * name whole, percent-encoded, so nothing in it can end the value or the
 * header, and `filename` an ASCII stand-in for a client that reads only that.
 */
export function contentDisposition(
  kind: "inline" | "attachment",
  name: string,
): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/gu, "_");
  const encoded = encodeURIComponent(
    name.replace(/\p{Cs}/gu, "\ufffd"),
  ).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
