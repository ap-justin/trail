import { expect, test } from "vitest";
import { extractCandidateKeys, linkifyKeys } from "./linkify.js";

const ORIGIN = "https://trail.example/";

test("extracts bare item keys and preserves deduplicated order", () => {
  expect(
    extractCandidateKeys(
      "Look at APP-269, (WEB-4), *OPS-12*, and APP-269 again!",
    ),
  ).toEqual([
    { key: "APP-269", productKey: "APP", number: 269 },
    { key: "WEB-4", productKey: "WEB", number: 4 },
    { key: "OPS-12", productKey: "OPS", number: 12 },
  ]);
});

test("linkifies bare keys while stripping trailing slash on publicUrl", () => {
  const existing = new Set(["APP-269", "OPS-12"]);
  expect(
    linkifyKeys(
      "See APP-269, OPS-12, and APP-269 (plus APP-999).",
      existing,
      ORIGIN,
    ),
  ).toBe(
    "See <https://trail.example/issues/APP-269|APP-269>, <https://trail.example/issues/OPS-12|OPS-12>, and <https://trail.example/issues/APP-269|APP-269> (plus APP-999).",
  );
});

test("skips Slack angle-bracket links and mentions", () => {
  const text =
    "Already <https://trail.example/issues/APP-269|APP-269> and <https://trail.example/issues/APP-270> and <#C123|APP-271> plus bare APP-272";
  expect(extractCandidateKeys(text).map((k) => k.key)).toEqual(["APP-272"]);
  expect(
    linkifyKeys(
      text,
      new Set(["APP-269", "APP-270", "APP-271", "APP-272"]),
      ORIGIN,
    ),
  ).toBe(
    "Already <https://trail.example/issues/APP-269|APP-269> and <https://trail.example/issues/APP-270> and <#C123|APP-271> plus bare <https://trail.example/issues/APP-272|APP-272>",
  );
});

test("skips inline code (single and double backticks) and fenced code blocks, including unclosed fences", () => {
  const text = [
    "Inline `APP-1` and double ``APP-7`` and nested `` `APP-8` `` and bare APP-2",
    "```",
    "APP-3 inside fence",
    "```",
    "Single-line ```APP-4``` then APP-5",
    "Unclosed ```APP-6",
  ].join("\n");
  expect(extractCandidateKeys(text).map((k) => k.key)).toEqual([
    "APP-2",
    "APP-5",
  ]);
  expect(
    linkifyKeys(
      text,
      new Set([
        "APP-1",
        "APP-2",
        "APP-3",
        "APP-4",
        "APP-5",
        "APP-6",
        "APP-7",
        "APP-8",
      ]),
      ORIGIN,
    ),
  ).toBe(
    [
      "Inline `APP-1` and double ``APP-7`` and nested `` `APP-8` `` and bare <https://trail.example/issues/APP-2|APP-2>",
      "```",
      "APP-3 inside fence",
      "```",
      "Single-line ```APP-4``` then <https://trail.example/issues/APP-5|APP-5>",
      "Unclosed ```APP-6",
    ].join("\n"),
  );
});

test("an unmatched single backtick does not swallow later keys", () => {
  const text = "it`s fixed in APP-269";
  expect(linkifyKeys(text, new Set(["APP-269"]), ORIGIN)).toBe(
    "it`s fixed in <https://trail.example/issues/APP-269|APP-269>",
  );
});

test("skips keys embedded in larger identifiers, branch names, or invalid shapes", () => {
  const text =
    "foo-APP-1 APP-2-bar my_APP-3 APP-4_test feat/APP-5 APP-6/sub xAPP-7 APP-8x 2026-12 A-1 APP-0 APP-01 app-9 APP-2147483648";
  expect(extractCandidateKeys(text)).toEqual([]);
  expect(extractCandidateKeys("APP-2147483647")).toEqual([
    { key: "APP-2147483647", productKey: "APP", number: 2147483647 },
  ]);
});

test("matches entity-encoded angle brackets and punctuation boundaries", () => {
  const text = "&lt;APP-269&gt; and APP-270: done? APP-271!";
  expect(
    linkifyKeys(text, new Set(["APP-269", "APP-270", "APP-271"]), ORIGIN),
  ).toBe(
    "&lt;<https://trail.example/issues/APP-269|APP-269>&gt; and <https://trail.example/issues/APP-270|APP-270>: done? <https://trail.example/issues/APP-271|APP-271>!",
  );
});

test("returns original string reference when no existing keys match", () => {
  const text = "Nothing to change for APP-999";
  expect(linkifyKeys(text, new Set(["APP-269"]), ORIGIN)).toBe(text);
  expect(linkifyKeys(text, new Set(), ORIGIN)).toBe(text);
});
