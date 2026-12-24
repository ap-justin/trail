import { eq, inArray, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { product, productKeyAlias } from "../db/schema.js";
import type { Tx } from "./tx.js";

const upperCased = (keys: readonly string[]) => [
  ...new Set(keys.map((k) => k.trim().toUpperCase())),
];

/**
 * The ids of the products these keys name, by upper-cased key: a product's own
 * key or one it had before a rename, in any case. A key that names none is left
 * out. Every lookup by a whole product key goes through here, while the searches
 * match part of a key themselves. It knows nothing of who asks, so the caller
 * still checks what they may see.
 */
export function productIdsByKey(
  db: Db | Tx,
  keys: readonly string[],
): Map<string, string> {
  const wanted = upperCased(keys);
  if (wanted.length === 0) return new Map();
  const held = db
    .select({ key: product.key, id: product.id })
    .from(product)
    .where(inArray(product.key, wanted))
    .all();
  const former = db
    .select({ key: productKeyAlias.key, id: productKeyAlias.productId })
    .from(productKeyAlias)
    .where(inArray(productKeyAlias.key, wanted))
    .all();
  return new Map([...held, ...former].map((r) => [r.key, r.id]));
}

/** On a query over `product`: the one this key names. */
export const productKeyed = (db: Db | Tx, key: string): SQL =>
  inArray(product.id, [...productIdsByKey(db, [key]).values()]);

/** These keys as their products have them now, each once, A to Z; one that names no product stays. */
export function currentKeys(db: Db | Tx, keys: readonly string[]): string[] {
  const ids = productIdsByKey(db, keys);
  const held = new Map(
    db
      .select({ id: product.id, key: product.key })
      .from(product)
      .where(inArray(product.id, [...ids.values()]))
      .all()
      .map((p) => [p.id, p.key]),
  );
  const now = upperCased(keys).map((k) => held.get(ids.get(k) ?? "") ?? k);
  return [...new Set(now)].sort();
}

/** The keys the product had before its renames. */
export const formerKeys = (db: Db | Tx, productId: string): string[] =>
  db
    .select({ key: productKeyAlias.key })
    .from(productKeyAlias)
    .where(eq(productKeyAlias.productId, productId))
    .all()
    .map((a) => a.key);
