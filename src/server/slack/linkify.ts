/** A parsed bare Trail item key candidate extracted from Slack mrkdwn text. */
export type ItemKeyRef = {
  /** Canonical key string, e.g. `APP-269`. */
  key: string;
  /** Uppercase product key, e.g. `APP`. */
  productKey: string;
  /** Positive integer item number, e.g. `269`. */
  number: number;
};

// product keys (2-10 chars of A-Z0-9 with at least one letter, matching product_key_check
// while excluding pure-number dates like 2026-12) followed by -[1-9]\d*
const keyPattern = /([A-Z0-9]{2,10})-([1-9]\d*)/g;
const hasLetter = /[A-Z]/;
const boundaryChar = /[A-Za-z0-9_/-]/;
const MAX_ITEM_NUMBER = 2_147_483_647;

type Segment = {
  start: number;
  end: number;
  plain: boolean;
};

/**
 * Splits Slack mrkdwn into plain-text segments and skipped regions (fenced code
 * blocks, single-line inline code spans, and Slack `<...>` links/mentions).
 */
function scanSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  let plainStart = 0;
  let i = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      segments.push({ start: plainStart, end, plain: true });
    }
  };

  while (i < text.length) {
    if (text[i] === "`") {
      let runEnd = i + 1;
      while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;
      const runLen = runEnd - i;

      // fenced code block (``` or longer); an unclosed fence consumes the rest of the text
      if (runLen >= 3) {
        flushPlain(i);
        const fence = "`".repeat(runLen);
        const close = text.indexOf(fence, runEnd);
        const end = close === -1 ? text.length : close + runLen;
        segments.push({ start: i, end, plain: false });
        i = end;
        plainStart = end;
        continue;
      }

      // inline code span (`...` or ``...``) on one line; an unmatched run stays plain text
      const newline = text.indexOf("\n", runEnd);
      const lineLimit = newline === -1 ? text.length : newline;
      let search = runEnd;
      let closeEnd = -1;
      while (search < lineLimit) {
        const idx = text.indexOf("`", search);
        if (idx === -1 || idx >= lineLimit) break;
        let matchEnd = idx + 1;
        while (matchEnd < lineLimit && text[matchEnd] === "`") matchEnd += 1;
        if (matchEnd - idx === runLen) {
          closeEnd = matchEnd;
          break;
        }
        search = matchEnd;
      }
      if (closeEnd !== -1) {
        flushPlain(i);
        segments.push({ start: i, end: closeEnd, plain: false });
        i = closeEnd;
        plainStart = closeEnd;
        continue;
      }
      i = runEnd;
      continue;
    }

    // Slack angle-bracket token (<https://...|label>, <@U...>, <#C...>, <!here>);
    // literal `<` arrives entity-encoded as `&lt;`
    if (text[i] === "<") {
      const close = text.indexOf(">", i + 1);
      const newline = text.indexOf("\n", i + 1);
      if (close > i + 1 && (newline === -1 || close < newline)) {
        flushPlain(i);
        const end = close + 1;
        segments.push({ start: i, end, plain: false });
        i = end;
        plainStart = end;
        continue;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flushPlain(text.length);
  return segments;
}

function isBareKeyMatch(
  fullText: string,
  absStart: number,
  absEnd: number,
  productKey: string,
  numberText: string,
): number | null {
  if (!hasLetter.test(productKey)) return null;
  if (absStart > 0 && boundaryChar.test(fullText[absStart - 1] ?? "")) {
    return null;
  }
  if (absEnd < fullText.length && boundaryChar.test(fullText[absEnd] ?? "")) {
    return null;
  }
  const num = Number(numberText);
  if (!Number.isSafeInteger(num) || num <= 0 || num > MAX_ITEM_NUMBER) {
    return null;
  }
  return num;
}

/**
 * Extracts unique bare item key candidates from Slack mrkdwn text, ignoring keys
 * inside code spans, fenced code blocks, Slack `<...>` tokens, or larger identifiers.
 */
export function extractCandidateKeys(text: string): ItemKeyRef[] {
  const found = new Map<string, ItemKeyRef>();
  for (const seg of scanSegments(text)) {
    if (!seg.plain) continue;
    const chunk = text.slice(seg.start, seg.end);
    keyPattern.lastIndex = 0;
    for (
      let match = keyPattern.exec(chunk);
      match !== null;
      match = keyPattern.exec(chunk)
    ) {
      const [key, productKey, numberText] = match;
      if (!productKey || !numberText) continue;
      const absStart = seg.start + match.index;
      const absEnd = absStart + key.length;
      const number = isBareKeyMatch(
        text,
        absStart,
        absEnd,
        productKey,
        numberText,
      );
      if (number === null) continue;
      if (!found.has(key)) {
        found.set(key, { key, productKey, number });
      }
    }
  }
  return [...found.values()];
}

/**
 * Rewrites bare item keys present in `existingKeys` into Slack mrkdwn links
 * `<${origin}/issues/${key}|${key}>`. Non-matching keys, code blocks, inline code,
 * and existing Slack `<...>` tokens are preserved untouched.
 */
export function linkifyKeys(
  text: string,
  existingKeys: ReadonlySet<string>,
  publicUrl: string,
): string {
  if (existingKeys.size === 0) return text;
  const origin = publicUrl.replace(/\/+$/, "");
  let changed = false;
  let out = "";

  for (const seg of scanSegments(text)) {
    const chunk = text.slice(seg.start, seg.end);
    if (!seg.plain) {
      out += chunk;
      continue;
    }

    let cursor = 0;
    keyPattern.lastIndex = 0;
    for (
      let match = keyPattern.exec(chunk);
      match !== null;
      match = keyPattern.exec(chunk)
    ) {
      const [key, productKey, numberText] = match;
      if (!productKey || !numberText || !existingKeys.has(key)) continue;
      const absStart = seg.start + match.index;
      const absEnd = absStart + key.length;
      if (
        isBareKeyMatch(text, absStart, absEnd, productKey, numberText) === null
      ) {
        continue;
      }
      out += chunk.slice(cursor, match.index);
      out += `<${origin}/issues/${key}|${key}>`;
      cursor = match.index + key.length;
      changed = true;
    }
    out += chunk.slice(cursor);
  }

  return changed ? out : text;
}
