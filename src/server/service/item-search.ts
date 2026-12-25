import { or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { foldAscii } from "../../shared/tags.js";
import { issue, product, productKeyAlias } from "../db/schema.js";

const likeText = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/** `column` contains `text`, ignoring the case of A-Z, with % and _ in `text` matched as themselves. */
export const contains = (column: SQLWrapper, text: string) =>
  sql`${column} like ${`%${likeText(text)}%`} escape '\\'`;

/** An item's key, like TRL-12, on any query over `issue`, joined to its product or not. */
export const itemKey = sql<string>`(select p.key from ${product} p where p.id = ${issue.productId}) || '-' || ${issue.number}`;

/** The items one of whose keys from before a rename passes `test`. */
const formerItemKey = (test: (key: SQL) => SQL) =>
  sql`${issue.productId} in (select a.product_id from ${productKeyAlias} a where ${test(sql`a.key || '-' || ${issue.number}`)})`;

/** The items one of whose keys, now or before a rename, or whose sourceKey starts with `text`. */
export const keyStarts = (text: string) => {
  const starts = (key: SQLWrapper) =>
    sql`${key} like ${`${likeText(text)}%`} escape '\\'`;
  return or(starts(itemKey), formerItemKey(starts), starts(issue.sourceKey));
};

/**
 * The items with a word in the title that starts with `text`, ignoring the
 * case of A-Z. `text` may go on past that word: "low ti" finds "Low tide".
 */
export const titleWordStarts = (text: string) => {
  const title = sql`lower(${issue.title})`;
  // in a GLOB, a character that means something stands for itself between brackets
  const words = foldAscii(text).replace(/[*?[]/g, "[$&]");
  // À to ῿: the accented Latin, Greek, Cyrillic and other letters a word goes on with
  return or(
    sql`${title} glob ${`${words}*`}`,
    sql`${title} glob ${`*[^a-z0-9À-῿]${words}*`}`,
  );
};

/** The items whose title, key (now or before a rename) or sourceKey contains `text`. */
export const itemMatches = (text: string) =>
  or(
    contains(issue.title, text),
    contains(itemKey, text),
    formerItemKey((key) => contains(key, text)),
    contains(issue.sourceKey, text),
  );

/**
 * 0 on an item `text` names exactly by a key or its sourceKey, else 1: ordered
 * by it, newer items whose keys merely contain `text` can't crowd that item out.
 */
export const exactRank = (text: string) => {
  const exact = text.trim().toUpperCase();
  return sql<number>`case when upper(${itemKey}) = ${exact} or ${formerItemKey((key) => sql`${key} = ${exact}`)} or ${issue.sourceKey} = ${exact} then 0 else 1 end`;
};
