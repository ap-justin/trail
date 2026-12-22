import type { WebBotLevel, WebBotRowView } from "@/lib/api-types";
import { searchText } from "@/lib/item-search";

/** The Bots tab's `?q=` and `?access=`; absent is every bot. */
export type BotSearch = { q?: string; access?: WebBotLevel };

const levels: readonly unknown[] = [
  "all",
  "scoped",
  "inbox",
  "none",
] satisfies WebBotLevel[];

const isLevel = (value: unknown): value is WebBotLevel =>
  levels.includes(value);

/** The search text as typed, and a known access level; anything else is dropped. */
export const validateBotSearch = (
  search: Record<string, unknown>,
): BotSearch => ({
  q: searchText(search.q),
  access: isLevel(search.access) ? search.access : undefined,
});

/**
 * Whether `query` appears, ignoring case, in the bot's name or title, or in a product or
 * project the row names. One that reaches all products or projects isn't named for each.
 */
export function matchesBot(row: WebBotRowView, query: string): boolean {
  const wanted = query.toLowerCase();
  return [
    row.bot.name,
    row.bot.title ?? "",
    ...row.products.flatMap((p) => [p.key, p.name]),
    ...row.projects.map((p) => p.name),
    ...row.productProjects.map((p) => p.name),
  ].some((text) => text.toLowerCase().includes(wanted));
}
