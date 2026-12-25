import { noStore } from "../api/bot-access.js";
import { handleError } from "../api/errors.js";
import { limitBody, MAX_BODY_BYTES } from "../api/routes.js";
import type { TrailAuth } from "../auth/auth.js";
import type { Db } from "../db/client.js";
import type { EventBus } from "../events/bus.js";
import type { Service } from "../service/index.js";
import { botAccessWebRoutes } from "./bot-access.js";
import { botRoutes } from "./bots.js";
import { createWebRouter, requireMember, requireOwnOrigin } from "./env.js";
import { eventRoutes, type LiveStreams } from "./events.js";
import { feedRoutes } from "./feed.js";
import { fileRoutes } from "./files.js";
import { itemRoutes } from "./items.js";
import { meRoutes } from "./me.js";
import { peopleRoutes } from "./people.js";
import { productRoutes } from "./products.js";
import { projectRoutes } from "./projects.js";
import { searchRoutes } from "./search.js";
import { sinceLastVisitRoutes } from "./since-last-visit.js";
import { tagRoutes } from "./tags.js";
import { waitingOnRoutes } from "./waiting-on.js";
import { workingNowRoutes } from "./working-now.js";

/**
 * The `/api/web` app the SPA calls with a session cookie. `GET /me` answers
 * anyone; every other route needs a member, and every write the app's own Origin.
 */
export function createWeb({
  db,
  service,
  bus,
  auth,
  streams,
  now,
}: {
  db: Db;
  service: Service;
  bus: EventBus;
  auth: TrailAuth;
  streams: LiveStreams;
  now?: () => number;
}) {
  const web = createWebRouter();
  web.onError(handleError);
  web.use("/bot-access/*", noStore);
  web.use(auth.viewer);
  // registered above the member guard, which never runs for it
  web.route("/", meRoutes(db, auth, { fileUploads: service.filesOn }));
  web.use(requireMember);
  web.use(requireOwnOrigin(auth));
  // streams its body, with a size limit of its own, so above the general one
  web.route("/", fileRoutes(db, service));
  web.use(limitBody(MAX_BODY_BYTES));
  web.route("/", botAccessWebRoutes(db, now));
  web.route("/", productRoutes(db));
  web.route("/", projectRoutes(db));
  web.route("/", itemRoutes(db, service));
  web.route("/", tagRoutes(db));
  web.route("/", feedRoutes(db));
  web.route("/", workingNowRoutes(db));
  web.route("/", waitingOnRoutes(db));
  web.route("/", sinceLastVisitRoutes(db));
  web.route("/", searchRoutes(db));
  web.route("/", peopleRoutes(db, bus));
  web.route("/", botRoutes(db, streams));
  web.route("/", eventRoutes(db, bus, auth, streams));
  return web;
}
