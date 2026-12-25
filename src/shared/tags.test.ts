import { expect, test } from "vitest";
import { botMentions, itemRefs } from "./tags.js";

const bots = ["Kit", "Kit Tran", "Scout", "R2.D2", "Équipe"].map((name) => ({
  name,
}));
const named = (text: string) =>
  botMentions(text, bots).map(({ start, end, bot }) => [
    text.slice(start, end),
    bot.name,
  ]);
const refs = (text: string) =>
  itemRefs(text).map(({ start, end, ref }) => [text.slice(start, end), ref]);

test("a bot is named by its whole name in any case, the longest name first", () => {
  expect(named("@kIT TRAN and (@Kit), @r2.d2. @scout's")).toEqual([
    ["@kIT TRAN", "Kit Tran"],
    ["@Kit", "Kit"],
    ["@r2.d2", "R2.D2"],
    ["@scout", "Scout"],
  ]);
  // only A-Z ignore case, as names are told apart
  expect(named("@Équipe @équipe")).toEqual([["@Équipe", "Équipe"]]);
});

test("an @ inside a word or an address, or a name that goes on, names no bot", () => {
  expect(
    named(
      "a@Scout.example a.@Scout @@Scout +@Scout @Scouts @Scout-two @Scout_2 @Scout.example @Scouté @Nobody Scout",
    ),
  ).toEqual([]);
});

test("an item's key is found in any case, with or without an @", () => {
  expect(refs("See orc-214, @ORC-7 (Doc2-17). ORC-1/ORC-2, ORC-3's")).toEqual([
    ["orc-214", "ORC-214"],
    ["@ORC-7", "ORC-7"],
    ["Doc2-17", "DOC2-17"],
    ["ORC-1", "ORC-1"],
    ["ORC-2", "ORC-2"],
    ["ORC-3", "ORC-3"],
  ]);
});

test("a key inside a longer word or an address is not an item's", () => {
  expect(
    refs(
      "a@ORC-1 _ORC-1 v.ORC-1 ORC-1-fix ORC-1.5 ORC-1a ORC-1é ORC- 2026-12-25 ABCDEFGHIJK-1",
    ),
  ).toEqual([]);
  expect(
    refs(
      "trail.example/items/ORC-1 (trail.example/?a=ORC-1&b=ORC-2) ssh://x/ORC-1 /items/ORC-1 ./ORC-1 ORC-9",
    ),
  ).toEqual([["ORC-9", "ORC-9"]]);
});

test("a comment as long as they get is read in a moment", () => {
  const longest = 64 * 1024;
  const started = performance.now();
  expect(itemRefs("A1-1,".repeat(longest / 5))).toHaveLength(13107);
  expect(itemRefs("A1-1 ".repeat(longest / 5))).toHaveLength(13107);
  expect(itemRefs("a.b/A1-1,".repeat(longest / 9))).toEqual([]);
  expect(performance.now() - started).toBeLessThan(2000);
});
