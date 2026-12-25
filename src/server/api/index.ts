import type { Db } from "../db/client.js";
import type { EventBus } from "../events/bus.js";
import type { Service } from "../service/index.js";
import type { LiveStreams } from "../web/events.js";
import { activityRoutes } from "./activity.js";
import { actorRoutes } from "./actors.js";
import { bearerKey } from "./auth.js";
import { botAccessRoutes } from "./bot-access.js";
import { commentRoutes } from "./comments.js";
import { decisionRoutes } from "./decisions.js";
import { createRouter } from "./env.js";
import { handleError } from "./errors.js";
import { fileRoutes } from "./files.js";
import { importRoutes } from "./import.js";
import { issueRoutes } from "./issues.js";
import { itemRoutes } from "./items.js";
import { messageStreamRoutes } from "./message-stream.js";
import { messageRoutes } from "./messages.js";
import { photoRoutes } from "./photos.js";
import { planRoutes } from "./plans.js";
import { productRoutes } from "./products.js";
import { projectRoutes } from "./projects.js";
import { jsonBodiesOnly, limitBody, MAX_BODY_BYTES } from "./routes.js";
import { searchRoutes } from "./search.js";
import { titleRoutes } from "./title.js";
import { webhookRoutes } from "./webhooks.js";

/** The `/api/v1` app: the spec and self-service bot access are public, every other route needs a bot key. */
export function createApi({
  db,
  service,
  bus,
  streams,
  publicUrl,
  now,
}: {
  db: Db;
  service: Service;
  bus: EventBus;
  streams: LiveStreams;
  publicUrl?: string;
  now?: () => number;
}) {
  const api = createRouter();
  api.onError(handleError);
  api.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
    description: "A bot's API key, as minted by `pnpm trail bot create`.",
  });
  // registered above the bearer middleware, which never runs for it
  api.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "trail", version: "1" },
    servers: [{ url: "/api/v1" }],
    security: [{ bearer: [] }],
  });
  api.route("/", botAccessRoutes({ db, publicUrl, now }));
  api.use(bearerKey(db));
  // raw bytes streamed through, with a size limit of its own, so above both limits below
  api.route("/", fileRoutes(service));
  api.use(jsonBodiesOnly);
  // Body limits sit behind the key check, so an unauthenticated caller can't make
  // them buffer a body. The import and the photo upload set their own and are
  // registered above the general limit, which never runs for them (the photo
  // delete reads no body).
  api.route("/", importRoutes(service));
  api.route("/", photoRoutes(service));
  api.use(limitBody(MAX_BODY_BYTES));
  api.route("/", productRoutes(service));
  api.route("/", projectRoutes(service));
  api.route("/", itemRoutes(service));
  api.route("/", searchRoutes(service));
  api.route("/", decisionRoutes(service));
  api.route("/", planRoutes(service));
  api.route("/", issueRoutes(service));
  api.route("/", commentRoutes(service));
  api.route("/", activityRoutes(service));
  api.route("/", actorRoutes(service));
  api.route("/", titleRoutes(service));
  api.route("/", webhookRoutes(service));
  api.route("/", messageRoutes(service));
  api.route("/", messageStreamRoutes({ db, service, bus, streams }));
  return api;
}
