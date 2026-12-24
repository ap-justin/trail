import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { actor, product } from "../db/schema.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { type Actor, botByRef } from "./keys.js";
import { productKeyed } from "./product-keys.js";
import type { Tx } from "./tx.js";
import { validRepoUrl } from "./validate.js";

/** What an operator change to a product did: the field's value before and after, null for none. */
export type ProductChange = { key: string; from: string | null; to: string };

type ProductRow = typeof product.$inferSelect;

function productByKey(tx: Tx, key: string): ProductRow {
  const found = tx.select().from(product).where(productKeyed(tx, key)).get();
  if (!found) {
    throw new NotFoundError(
      `no product ${key}: \`trail products owners\` lists every product's key`,
    );
  }
  return found;
}

const botLabel = (row: { id: string; displayName: string }) =>
  `${row.displayName} (${row.id})`;

/**
 * Makes the bot `botRef` names (id, label or name, as `renameBot` finds it)
 * the product's owner: it adds todos, accepts issues from triage and cancels
 * any item (an item's filer may cancel it too). An operator write: no activity
 * event, as a bot rename has none.
 */
export function setProductOwner(
  db: Db,
  key: string,
  botRef: string,
): ProductChange {
  return db.transaction(
    (tx) => {
      const target = productByKey(tx, key);
      const bot = botByRef(tx, botRef, "a product's owner is a bot");
      const before =
        target.ownerId === null
          ? undefined
          : tx.select().from(actor).where(eq(actor.id, target.ownerId)).get();
      tx.update(product)
        .set({ ownerId: bot.id, updatedAt: new Date() })
        .where(eq(product.id, target.id))
        .run();
      return {
        key: target.key,
        from: before ? botLabel(before) : null,
        to: botLabel(bot),
      };
    },
    { behavior: "immediate" },
  );
}

/**
 * Runs `mint` (`createBotTx` or `createKeyTx`) and makes its bot the owner of
 * the ownerless product `key`, all in one transaction: a product that doesn't
 * exist or has an owner, or a refused mint, leaves no bot, key or owner behind.
 * An operator write: no activity event, as `setProductOwner` has none.
 */
export function mintOwnerOf<T extends { actor: Actor }>(
  db: Db,
  key: string,
  mint: (tx: Tx) => T,
): T & { product: string } {
  return db.transaction(
    (tx) => {
      const target = productByKey(tx, key);
      if (target.ownerId !== null) {
        const owner = tx
          .select()
          .from(actor)
          .where(eq(actor.id, target.ownerId))
          .get();
        throw new ConflictError(
          `${target.key} is already owned by ${owner ? botLabel(owner) : target.ownerId}, so nothing was created: run this again without --owner-of, then \`trail products set-owner ${target.key} <bot>\` if the new owner should replace it`,
        );
      }
      const minted = mint(tx);
      tx.update(product)
        .set({ ownerId: minted.actor.id, updatedAt: new Date() })
        .where(eq(product.id, target.id))
        .run();
      return { ...minted, product: target.key };
    },
    { behavior: "immediate" },
  );
}

/**
 * Leaves the product with no owner, so its triage and its todos wait for
 * one; `from` is null when it had none and nothing changed. An operator
 * write: no activity event, as `setProductOwner` has none.
 */
export function clearProductOwner(
  db: Db,
  key: string,
): { key: string; from: string | null } {
  return db.transaction(
    (tx) => {
      const target = productByKey(tx, key);
      if (target.ownerId === null) return { key: target.key, from: null };
      const before = tx
        .select()
        .from(actor)
        .where(eq(actor.id, target.ownerId))
        .get();
      tx.update(product)
        .set({ ownerId: null, updatedAt: new Date() })
        .where(eq(product.id, target.id))
        .run();
      return {
        key: target.key,
        from: before ? botLabel(before) : target.ownerId,
      };
    },
    { behavior: "immediate" },
  );
}

/** Every product's key and its owner bot's name, null for none, in key order. */
export function listProductOwners(
  db: Db,
): { key: string; owner: string | null }[] {
  return db
    .select({ key: product.key, owner: actor.displayName })
    .from(product)
    .leftJoin(actor, eq(actor.id, product.ownerId))
    .orderBy(asc(product.key))
    .all();
}

/** Sets the product's GitHub repository URL, as `update_product`'s repoUrl takes it. */
export function setProductRepo(
  db: Db,
  key: string,
  url: string,
): ProductChange {
  const repoUrl = validRepoUrl(url) as string;
  return db.transaction(
    (tx) => {
      const target = productByKey(tx, key);
      tx.update(product)
        .set({ repoUrl, updatedAt: new Date() })
        .where(eq(product.id, target.id))
        .run();
      return { key: target.key, from: target.repoUrl, to: repoUrl };
    },
    { behavior: "immediate" },
  );
}
