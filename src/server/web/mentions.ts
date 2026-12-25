import { and, eq, inArray, type SQL } from "drizzle-orm";
import type { WebMentionsView } from "../../shared/schemas.js";
import { botMentions, itemRefs } from "../../shared/tags.js";
import type { Db } from "../db/client.js";
import { actor, issue, product } from "../db/schema.js";
import { productIdsByKey } from "../service/product-keys.js";
import { amongProducts } from "../service/visible.js";
import type { Member } from "./env.js";
import { visibleIds } from "./visible.js";

/** How many keys one query looks up: SQLite bounds a query's parameters, and a long comment can hold thousands. */
const LOOKUP_MAX = 500;

/**
 * What these texts name, for this viewer: the bots named with an @, told of
 * it or not, and the items whose key they spell, found as `visibleItem` finds
 * one. A hidden item is left out exactly as a missing one is.
 */
export function mentionsIn(
  db: Db,
  member: Member,
  texts: readonly string[],
): WebMentionsView {
  return {
    bots: botsNamed(db, member, texts),
    items: itemsNamed(db, member, texts),
  };
}

function botsNamed(
  db: Db,
  member: Member,
  texts: readonly string[],
): WebMentionsView["bots"] {
  if (!texts.some((text) => text.includes("@"))) return [];
  const bots = db
    .select({ id: actor.id, name: actor.displayName })
    .from(actor)
    .where(eq(actor.kind, "bot"))
    .all();
  const named = new Set(
    texts.flatMap((text) => botMentions(text, bots).map(({ bot }) => bot)),
  );
  return [...named].map(({ id, name }) => ({
    name,
    // only the owner opens a bot's page
    id: member.kind === "owner" ? id : null,
  }));
}

function itemsNamed(
  db: Db,
  member: Member,
  texts: readonly string[],
): WebMentionsView["items"] {
  const refs = [
    ...new Set(texts.flatMap((text) => itemRefs(text).map(({ ref }) => ref))),
  ];
  const ids = visibleIds(member);
  const found = new Map<string, WebMentionsView["items"][number]>();
  const read = (where: SQL | undefined) =>
    db
      .select({
        productId: issue.productId,
        number: issue.number,
        sourceKey: issue.sourceKey,
        productKey: product.key,
        title: issue.title,
        type: issue.type,
        status: issue.status,
      })
      .from(issue)
      .innerJoin(product, eq(product.id, issue.productId))
      .where(and(amongProducts(issue.productId, ids), where))
      .all()
      .map(({ productId, number, sourceKey, productKey, ...shown }) => ({
        at: `${productId}-${number}`,
        sourceKey,
        item: { key: `${productKey}-${number}`, ...shown },
      }));

  for (let i = 0; i < refs.length; i += LOOKUP_MAX) {
    const asked = refs.slice(i, i + LOOKUP_MAX).map((ref) => {
      const dash = ref.indexOf("-");
      return {
        ref,
        product: ref.slice(0, dash),
        number: Number(ref.slice(dash + 1)),
      };
    });
    const productIds = productIdsByKey(
      db,
      asked.map((a) => a.product),
    );
    const byKey = asked.flatMap(({ ref, product, number }) => {
      const id = productIds.get(product);
      return id === undefined ? [] : [{ ref, id, number }];
    });
    if (byKey.length > 0) {
      // products × numbers over-fetches pairs no text names, which match no ref below; as two
      // lists the unique index on both serves it
      const items = new Map(
        read(
          and(
            inArray(issue.productId, [...new Set(byKey.map((a) => a.id))]),
            inArray(issue.number, [...new Set(byKey.map((a) => a.number))]),
          ),
        ).map(({ at, item }) => [at, item]),
      );
      for (const { ref, id, number } of byKey) {
        const item = items.get(`${id}-${number}`);
        if (item) found.set(ref, { ref, ...item });
      }
    }
    const rest = asked.flatMap(({ ref }) => (found.has(ref) ? [] : [ref]));
    if (rest.length > 0) {
      for (const { sourceKey, item } of read(inArray(issue.sourceKey, rest)))
        if (sourceKey !== null)
          found.set(sourceKey, { ref: sourceKey, ...item });
    }
  }
  return [...found.values()];
}
