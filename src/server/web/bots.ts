import { createRoute, z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import {
  errorSchema,
  webBotListSchema,
  webBotPageSchema,
} from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import { actor, actorPhoto } from "../db/schema.js";
import { botContacts, lastActiveTimes } from "../service/bot-contacts.js";
import {
  allowedActions,
  compareNames,
  liveScopes,
  messagingOf,
  reachesOf,
  wakesOnMessage,
} from "../service/bot-reach.js";
import { NotFoundError } from "../service/errors.js";
import { handlerOf } from "../service/keys.js";
import { createWebRouter, ownerOnly } from "./env.js";
import type { LiveStreams } from "./events.js";
import {
  actorsById,
  selectWebActors,
  toWebActor,
  webActorColumns,
} from "./visible.js";

const listBots = createRoute({
  method: "get",
  path: "/bots",
  responses: {
    200: jsonContent(
      webBotListSchema,
      "Every bot, where its live keys reach, and the bots it works with most",
    ),
  },
});

const readBot = createRoute({
  method: "get",
  path: "/bots/{id}",
  request: {
    params: z.object({
      id: z.string().min(1).meta({ description: "The bot's id." }),
    }),
  },
  responses: {
    200: jsonContent(
      webBotPageSchema,
      "What the bot's live keys allow together, and its contact with each bot it works with",
    ),
    404: jsonContent(errorSchema, "id is not a bot's id"),
  },
});

/** The bots, what they reach and who they work with, read-only and for the person who runs trail alone. */
export function botRoutes(db: Db, streams: LiveStreams) {
  const bots = createWebRouter();
  bots.use("/bots", ownerOnly);
  bots.use("/bots/*", ownerOnly);
  return bots
    .openapi(listBots, (c) => {
      const reachOf = reachesOf(db, liveScopes(db));
      const lastActive = lastActiveTimes(db);
      const contacts = botContacts(db);
      const items = selectWebActors(db)
        .where(eq(actor.kind, "bot"))
        .all()
        .map((row) => ({ row, active: lastActive.get(row.id) ?? null }))
        .sort(
          (a, b) =>
            (b.active?.getTime() ?? 0) - (a.active?.getTime() ?? 0) ||
            compareNames(a.row.name, b.row.name),
        )
        .map(({ row, active }) => {
          const worksWith = contacts.get(row.id) ?? [];
          return {
            bot: toWebActor(row),
            ...reachOf(row.id),
            lastActiveAt: active?.toISOString() ?? null,
            worksWith: {
              total: worksWith.length,
              top: worksWith.slice(0, 3).map((w) => w.bot.name),
            },
          };
        });
      return c.json({ items }, 200);
    })
    .openapi(readBot, (c) => {
      const row = db
        .select({ ...webActorColumns, handlerId: actor.handlerId })
        .from(actor)
        .leftJoin(actorPhoto, eq(actorPhoto.actorId, actor.id))
        .where(
          and(eq(actor.id, c.req.valid("param").id), eq(actor.kind, "bot")),
        )
        .get();
      if (!row) throw new NotFoundError("no bot with that id");
      const { handlerId, ...bot } = row;
      const byBot = liveScopes(db, bot.id);
      const scopes = byBot.get(bot.id) ?? [];
      const contacts = botContacts(db, bot.id).get(bot.id) ?? [];
      const actorOf = actorsById(
        db,
        contacts.map((w) => w.bot.id),
      );
      return c.json(
        {
          bot: toWebActor(bot),
          ...reachesOf(db, byBot)(bot.id),
          lastActiveAt:
            lastActiveTimes(db, bot.id).get(bot.id)?.toISOString() ?? null,
          liveKeys: scopes.length,
          actions: allowedActions(scopes),
          messaging: messagingOf(db, bot.id, scopes),
          wakes: wakesOnMessage(db, bot.id, (id) =>
            streams.has(id, "messages"),
          ),
          handler: handlerOf(db, handlerId)?.name ?? null,
          worksWith: contacts.map((w) => ({
            ...w,
            bot: actorOf(w.bot.id),
            lastAt: w.lastAt.toISOString(),
          })),
        },
        200,
      );
    });
}
