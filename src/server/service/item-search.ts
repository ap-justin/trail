import { or, type SQLWrapper, sql } from "drizzle-orm";
import { issue, product } from "../db/schema.js";

/** `column` contains `text`, ignoring the case of A-Z, with % and _ in `text` matched as themselves. */
export const contains = (column: SQLWrapper, text: string) =>
  sql`${column} like ${`%${text.replace(/[\\%_]/g, "\\$&")}%`} escape '\\'`;

/** An item's key, like TRL-12, on any query over `issue`, joined to its product or not. */
export const itemKey = sql<string>`(select p.key from ${product} p where p.id = ${issue.productId}) || '-' || ${issue.number}`;

/** The items whose title, key or sourceKey contains `text`. */
export const itemMatches = (text: string) =>
  or(
    contains(issue.title, text),
    contains(itemKey, text),
    contains(issue.sourceKey, text),
  );

/**
 * 0 on an item `text` names exactly by its key or sourceKey, else 1: ordered
 * by it, newer items whose keys merely contain `text` can't crowd that item out.
 */
export const exactRank = (text: string) => {
  const exact = text.trim().toUpperCase();
  return sql<number>`case when upper(${itemKey}) = ${exact} or ${issue.sourceKey} = ${exact} then 0 else 1 end`;
};
