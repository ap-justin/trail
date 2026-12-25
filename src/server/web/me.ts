import { createRoute } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { type MeView, meSchema } from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { TrailAuth } from "../auth/auth.js";
import { isLoopbackHost } from "../auth/preview.js";
import type { Viewer } from "../auth/viewer.js";
import type { Db } from "../db/client.js";
import { actor } from "../db/schema.js";
import { photoUrlOf } from "../service/photos.js";
import { createWebRouter } from "./env.js";

const getMe = createRoute({
  method: "get",
  path: "/me",
  responses: { 200: jsonContent(meSchema, "Who is signed in") },
});

/** The owner actor's name, or the configured login until an account has claimed the owner. */
export function ownerName(db: Db, ownerLogin: string): string {
  const row = db
    .select({ name: actor.displayName })
    .from(actor)
    .where(eq(actor.isOwner, true))
    .get();
  return row?.name ?? ownerLogin;
}

function meOf(
  db: Db,
  viewer: Viewer,
  shared: Pick<
    MeView,
    "ownerName" | "emailSignIn" | "previewSignIn" | "fileUploads"
  >,
): MeView {
  if (viewer.kind === "anonymous") {
    return {
      state: viewer.kind,
      login: null,
      email: null,
      actor: null,
      products: [],
      ...shared,
    };
  }
  if (viewer.kind === "not_invited") {
    return {
      state: viewer.kind,
      login: viewer.login,
      email: "email" in viewer ? viewer.email : null,
      actor: null,
      products: [],
      ...shared,
    };
  }
  return {
    state: viewer.kind,
    login: viewer.login,
    email: viewer.actor.githubId === null ? viewer.actor.email : null,
    actor: {
      id: viewer.actor.id,
      name: viewer.actor.displayName,
      kind: "human",
      photoUrl: photoUrlOf(db, viewer.actor.id),
      title: null,
    },
    products: viewer.products.map(({ key, name, kind }) => ({
      key,
      name,
      kind,
    })),
    ...shared,
  };
}

/** `GET /me`, which answers every viewer, signed in or not. */
export function meRoutes(
  db: Db,
  auth: TrailAuth,
  { fileUploads }: Pick<MeView, "fileUploads">,
) {
  return createWebRouter().openapi(getMe, (c) =>
    c.json(
      meOf(db, c.var.viewer, {
        ownerName: ownerName(db, auth.ownerLogin),
        emailSignIn: auth.emailSignIn,
        previewSignIn: auth.previewSignIn !== null && isLoopbackHost(c.req.raw),
        fileUploads,
      }),
      200,
    ),
  );
}
