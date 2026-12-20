import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type {
  BotAccessScopeInput,
  BotAccessScopeView,
} from "../../shared/schemas.js";
import type { Db } from "../db/client.js";
import {
  type ApiKeyAction,
  actor,
  apiKey,
  apiKeyActions,
  type BotAccessRequestKind,
  type BotAccessRequestStatus,
  type BotAccessScopeSpec,
  botAccessRequest,
  type ProductKind,
  product,
  project,
  projectProduct,
} from "../db/schema.js";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  ValidationError,
} from "./errors.js";
import {
  createBotTx,
  type KeyActor,
  type KeyScopeInput,
  liveKeyScope,
  messagingBotIds,
  replaceKeyScopeTx,
  scopeView,
  validateKeyScope,
} from "./keys.js";
import type { Tx } from "./tx.js";
import { validBotTitle } from "./validate.js";

export const BOT_ACCESS_TTL_MS = 10 * 60_000;
// One signup can poll for the full ten minutes within the 120-poll IP limit.
export const BOT_ACCESS_POLL_INTERVAL_SECONDS = 5;
/** Wrong verification codes on one request before it denies itself; the row's check caps the counter at this too. */
export const BOT_ACCESS_MAX_FAILED_CODE_ATTEMPTS = 5;

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Fixed-window limiter with an injectable clock (`now` returns epoch ms). */
export function createClockLimiter({
  max,
  windowMs,
  now = Date.now,
}: {
  max: number;
  windowMs: number;
  now?: () => number;
}) {
  const windows = new Map<string, { opened: number; count: number }>();
  const open = (key: string, current: number) => {
    const w = windows.get(key);
    return w && current - w.opened < windowMs ? w : undefined;
  };
  return {
    wait(key: string): number {
      const current = now();
      const w = open(key, current);
      if (!w || w.count < max) return 0;
      return Math.ceil((w.opened + windowMs - current) / 1000);
    },
    take(key: string): void {
      const current = now();
      const w = open(key, current);
      if (w) w.count++;
      else windows.set(key, { opened: current, count: 1 });
      if (windows.size > 10_000) {
        for (const [k, v] of windows) {
          if (current - v.opened >= windowMs) windows.delete(k);
        }
      }
    },
  };
}

export type BotAccessOptions = {
  now?: () => Date;
  publicUrl?: string;
  generateUserCode?: () => string;
};

export type BotAccessRequestCreated = {
  id: string;
  kind: BotAccessRequestKind;
  userCode: string;
  approvalPath: string;
  approvalUrl: string;
  pollToken: string;
  expiresAt: Date;
  pollIntervalSeconds: number;
};

export type BotAccessOwnerRequest = {
  id: string;
  kind: BotAccessRequestKind;
  status: BotAccessRequestStatus;
  expired: boolean;
  deniedForWrongCodes: boolean;
  expiresAt: Date;
  createdAt: Date;
  decidedAt: Date | null;
  bot: {
    id: string | null;
    name: string;
    label: string | null;
    title: string | null;
    keyPrefix: string | null;
    currentScope: BotAccessScopeView | null;
  };
  requestedScope: BotAccessScopeView;
  approvedName: string | null;
  approvedScope: BotAccessScopeView | null;
  availableProducts: {
    key: string;
    name: string;
    kind: ProductKind;
    ownerId: string | null;
  }[];
  availableProjects: { slug: string; name: string; productKeys: string[] }[];
  availableBots: { id: string; name: string; title: string | null }[];
};

export type BotAccessPollResult =
  | { status: "pending"; expiresAt: Date }
  | { status: "denied" }
  | { status: "expired" }
  | {
      status: "approved";
      kind: BotAccessRequestKind;
      key?: string;
      bot: {
        id: string;
        name: string;
        label: string | null;
        title: string | null;
      };
      scope: BotAccessScopeView;
    };

const sha256Bytes = (value: string) =>
  createHash("sha256").update(value).digest();
const sha256Hex = (value: string) => sha256Bytes(value).toString("hex");

function randomUserCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i++) {
    raw += USER_CODE_ALPHABET[(bytes[i] as number) & 31];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function nowDate(options: BotAccessOptions): Date {
  return options.now?.() ?? new Date();
}

/**
 * Whether the ten-minute window closing ends this request's claim. A scope
 * edit takes effect when it is decided and only its confirmation is claimed,
 * so its claim never lapses; a signup mints its key at claim, so a lapsed
 * window means no key.
 */
function claimHasLapsed(
  row: {
    status: BotAccessRequestStatus;
    kind: BotAccessRequestKind;
    expiresAt: Date;
  },
  now: Date,
): boolean {
  return (
    row.expiresAt.getTime() <= now.getTime() &&
    !(row.status === "approved" && row.kind === "scope_edit")
  );
}

function approvalUrls(id: string, publicUrl?: string) {
  const approvalPath = `/bot-access/${id}`;
  const base = publicUrl?.trim().replace(/\/+$/, "");
  return {
    approvalPath,
    approvalUrl: base ? `${base}${approvalPath}` : approvalPath,
  };
}

function nonEmptyTrimmed(raw: string, field: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new ValidationError(`${field} must not be empty`);
  }
  return trimmed;
}

function normalizeUserCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

const invalidUserCode = () =>
  new ValidationError(
    "verification code does not match the code shown by the bot",
    "invalid_user_code",
  );

function userCodeMatches(raw: string, expectedCode: string): boolean {
  const actual = Buffer.from(normalizeUserCode(raw));
  const expected = Buffer.from(normalizeUserCode(expectedCode));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function verifyPollToken(token: string, expectedHashHex: string): boolean {
  const actual = sha256Bytes(token);
  const expected = Buffer.from(expectedHashHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function scopeSpecToKeyInput(spec: BotAccessScopeSpec): KeyScopeInput {
  const messaging = spec.messaging ? { messaging: spec.messaging } : {};
  if (spec.inboxOnly) return { inboxOnly: true, ...messaging };
  return {
    ...(spec.products?.length ? { products: spec.products } : {}),
    ...(spec.projects?.length ? { projects: spec.projects } : {}),
    ...(spec.actions != null ? { actions: spec.actions } : {}),
    ...messaging,
  };
}

function scopeSpecToView(
  db: Db | Tx,
  spec: BotAccessScopeSpec,
): BotAccessScopeView {
  // Stored specs carry messaging bots by actor id; views name them, A to Z.
  const botIds = spec.messaging?.bots ?? [];
  const nameById = new Map(
    (botIds.length
      ? db
          .select({ id: actor.id, displayName: actor.displayName })
          .from(actor)
          .where(inArray(actor.id, botIds))
          .all()
      : []
    ).map((b) => [b.id, b.displayName] as const),
  );
  const messaging = {
    mode: spec.messaging?.mode ?? "send",
    peers: spec.messaging?.peers ?? "all",
    bots: botIds.map((id) => nameById.get(id) ?? id).sort(),
  };
  if (spec.inboxOnly) {
    return {
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging,
    };
  }
  const products = spec.products === undefined ? null : spec.products;
  const projects = products === null ? null : (spec.projects ?? []);
  return {
    products,
    projects,
    actions: spec.actions ?? null,
    messaging,
  };
}

/** A scope edit that named no messaging keeps the key's, spelled out so views show the whole scope. */
function withCurrentMessaging(
  tx: Tx,
  keyId: string,
  spec: BotAccessScopeSpec,
): BotAccessScopeSpec {
  if (spec.messaging) return spec;
  const live = liveKeyScope(tx, keyId);
  if (!live?.messaging) return spec;
  return {
    ...spec,
    messaging: {
      mode: live.messaging.mode,
      peers: live.messaging.peers,
      bots: live.messaging.bots.map((b) => b.id),
    },
  };
}

/** A signup that named no messaging sends to scoped peers only, unless its scope is unrestricted. */
function withSignupMessagingDefault(
  spec: BotAccessScopeSpec,
): BotAccessScopeSpec {
  if (spec.messaging) return spec;
  return {
    ...spec,
    messaging: {
      mode: "send",
      peers:
        !spec.inboxOnly && spec.products === null && spec.actions === null
          ? "all"
          : "scoped",
      bots: [],
    },
  };
}

/**
 * The stored form of a requested scope. Validation never lists the products
 * or projects that exist: a signup arrives with no key, and the owner reading
 * a refusal while deciding already sees them on the request view.
 */
function canonicalScopeSpec(
  tx: Tx | Db,
  input: BotAccessScopeInput | BotAccessScopeSpec,
): BotAccessScopeSpec {
  const messaging = input.messaging
    ? {
        ...(input.messaging.mode ? { mode: input.messaging.mode } : {}),
        ...(input.messaging.peers ? { peers: input.messaging.peers } : {}),
        ...(input.messaging.bots
          ? { bots: messagingBotIds(tx, input.messaging.bots) }
          : {}),
      }
    : undefined;
  if (input.inboxOnly) {
    if (
      (input.products?.length ?? 0) > 0 ||
      (input.projects?.length ?? 0) > 0 ||
      (input.actions?.length ?? 0) > 0
    ) {
      throw new ValidationError(
        "an inbox-only key takes no products, projects or actions: leave them out or pass them empty",
      );
    }
    validateKeyScope(
      tx,
      { inboxOnly: true, messaging },
      { listExisting: false },
    );
    return { inboxOnly: true, ...(messaging ? { messaging } : {}) };
  }

  const hasProductsList = Array.isArray(input.products);
  const hasProjectsList = Array.isArray(input.projects);
  const productsCount = input.products?.length ?? 0;
  const projectsCount = input.projects?.length ?? 0;

  if (input.products === null && projectsCount > 0) {
    throw new ValidationError(
      "products cannot be null when projects are listed: send products: [] for project-only access",
    );
  }
  if (input.projects === null && productsCount > 0) {
    throw new ValidationError(
      "projects cannot be null when products are listed: omit projects or send []",
    );
  }
  if (
    (hasProductsList || hasProjectsList) &&
    productsCount === 0 &&
    projectsCount === 0
  ) {
    throw new ValidationError(
      "products and projects cannot both be empty: set inboxOnly: true for inbox-only access, or leave both out for unrestricted access",
    );
  }

  const keyInput = scopeSpecToKeyInput({
    products: input.products ?? null,
    projects: input.projects ?? null,
    actions: (input.actions ?? null) as ApiKeyAction[] | null,
    messaging,
  });
  validateKeyScope(tx, keyInput, { listExisting: false });

  const products =
    productsCount > 0
      ? [
          ...new Set(
            (input.products as string[]).map((p) => p.trim().toUpperCase()),
          ),
        ].sort()
      : hasProjectsList && projectsCount > 0
        ? []
        : projectsCount > 0
          ? []
          : null;
  const projects =
    projectsCount > 0
      ? [...new Set((input.projects as string[]).map((p) => p.trim()))].sort()
      : productsCount > 0
        ? []
        : null;
  const actionSet =
    input.actions == null ? null : new Set(input.actions.map((a) => a.trim()));
  const actions =
    actionSet === null ? null : apiKeyActions.filter((a) => actionSet.has(a));

  return { products, projects, actions, ...(messaging ? { messaging } : {}) };
}

function isPendingCodeCollision(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    err.code === "SQLITE_CONSTRAINT_UNIQUE" &&
    err.message.includes("user_code")
  );
}

function insertRequestWithCode(
  tx: Tx,
  options: BotAccessOptions,
  buildValues: (
    userCode: string,
    pollTokenHash: string,
  ) => typeof botAccessRequest.$inferInsert,
): { id: string; userCode: string; pollToken: string } {
  const pollToken = randomBytes(32).toString("base64url");
  const pollTokenHash = sha256Hex(pollToken);
  const nextCode = options.generateUserCode ?? randomUserCode;

  for (let attempt = 0; attempt < 8; attempt++) {
    const userCode = nextCode();
    const existing = tx
      .select({ id: botAccessRequest.id })
      .from(botAccessRequest)
      .where(
        and(
          eq(botAccessRequest.userCode, userCode),
          eq(botAccessRequest.status, "pending"),
        ),
      )
      .get();
    if (existing) continue;
    try {
      const inserted = tx
        .insert(botAccessRequest)
        .values(buildValues(userCode, pollTokenHash))
        .returning({ id: botAccessRequest.id })
        .get();
      return { id: inserted.id, userCode, pollToken };
    } catch (err) {
      if (isPendingCodeCollision(err)) continue;
      throw err;
    }
  }
  throw new ConflictError("could not allocate a unique verification code");
}

function ownerViewFromRow(
  db: Db | Tx,
  row: typeof botAccessRequest.$inferSelect,
  now: Date,
): BotAccessOwnerRequest {
  let bot: BotAccessOwnerRequest["bot"];
  if (row.kind === "signup") {
    const claimedActor = row.actorId
      ? db
          .select({
            id: actor.id,
            displayName: actor.displayName,
            label: actor.label,
            title: actor.title,
          })
          .from(actor)
          .where(eq(actor.id, row.actorId))
          .get()
      : undefined;
    bot = claimedActor
      ? {
          id: claimedActor.id,
          name: claimedActor.displayName,
          label: claimedActor.label,
          title: claimedActor.title,
          keyPrefix: null,
          currentScope: null,
        }
      : {
          id: null,
          name: row.approvedName ?? (row.requestedName as string),
          label: row.requestedLabel,
          title: row.requestedTitle,
          keyPrefix: null,
          currentScope: null,
        };
  } else {
    const targetActor = db
      .select({
        id: actor.id,
        displayName: actor.displayName,
        label: actor.label,
        title: actor.title,
      })
      .from(actor)
      .where(eq(actor.id, row.actorId as string))
      .get();
    const targetKey = db
      .select({
        id: apiKey.id,
        prefix: apiKey.prefix,
        actions: apiKey.actions,
        revokedAt: apiKey.revokedAt,
      })
      .from(apiKey)
      .where(eq(apiKey.id, row.apiKeyId as string))
      .get();
    const live =
      targetKey && !targetKey.revokedAt
        ? liveKeyScope(db as Db, targetKey.id)
        : undefined;
    bot = {
      id: targetActor?.id ?? row.actorId,
      name: targetActor?.displayName ?? "",
      label: targetActor?.label ?? null,
      title: targetActor?.title ?? null,
      keyPrefix: targetKey?.prefix ?? null,
      currentScope:
        targetKey && live
          ? scopeView({ ...live, actions: targetKey.actions })
          : null,
    };
  }

  const availableProducts = db
    .select({
      key: product.key,
      name: product.name,
      kind: product.kind,
      ownerId: product.ownerId,
    })
    .from(product)
    .orderBy(asc(product.key))
    .all();
  const projectRows = db
    .select({ slug: project.slug, name: project.name, key: product.key })
    .from(project)
    .leftJoin(projectProduct, eq(project.id, projectProduct.projectId))
    .leftJoin(product, eq(projectProduct.productId, product.id))
    .orderBy(asc(project.slug), asc(product.key))
    .all();
  const availableProjects: BotAccessOwnerRequest["availableProjects"] = [];
  for (const { slug, name, key } of projectRows) {
    let entry = availableProjects.at(-1);
    if (entry?.slug !== slug) {
      entry = { slug, name, productKeys: [] };
      availableProjects.push(entry);
    }
    if (key !== null) entry.productKeys.push(key);
  }
  const availableBots = db
    .select({ id: actor.id, name: actor.displayName, title: actor.title })
    .from(actor)
    .where(eq(actor.kind, "bot"))
    .orderBy(asc(actor.displayName))
    .all();

  const expired =
    (row.status === "pending" || row.status === "approved") &&
    claimHasLapsed(row, now);

  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    expired,
    deniedForWrongCodes:
      row.status === "denied" &&
      row.failedCodeAttempts >= BOT_ACCESS_MAX_FAILED_CODE_ATTEMPTS,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
    bot,
    requestedScope: scopeSpecToView(db, row.requestedScope),
    approvedName: row.approvedName,
    approvedScope: row.approvedScope
      ? scopeSpecToView(db, row.approvedScope)
      : null,
    availableProducts,
    availableProjects,
    availableBots,
  };
}

export function createBotAccessSignupRequest(
  db: Db,
  input: {
    name: string;
    label?: string;
    title?: string;
    scope?: BotAccessScopeInput;
  },
  options: BotAccessOptions = {},
): BotAccessRequestCreated {
  const requestedName = nonEmptyTrimmed(input.name, "name");
  const requestedLabel =
    input.label === undefined ? null : nonEmptyTrimmed(input.label, "label");
  const requestedTitle =
    input.title === undefined ? null : validBotTitle(input.title);
  const createdAt = nowDate(options);
  const expiresAt = new Date(createdAt.getTime() + BOT_ACCESS_TTL_MS);

  const created = db.transaction(
    (tx) => {
      const requestedScope = withSignupMessagingDefault(
        canonicalScopeSpec(tx, input.scope ?? { inboxOnly: true }),
      );
      return insertRequestWithCode(tx, options, (userCode, pollTokenHash) => ({
        kind: "signup",
        status: "pending",
        userCode,
        pollTokenHash,
        requestedName,
        requestedLabel,
        requestedTitle,
        requestedScope,
        expiresAt,
        createdAt,
      }));
    },
    { behavior: "immediate" },
  );

  return {
    id: created.id,
    kind: "signup",
    userCode: created.userCode,
    ...approvalUrls(created.id, options.publicUrl),
    pollToken: created.pollToken,
    expiresAt,
    pollIntervalSeconds: BOT_ACCESS_POLL_INTERVAL_SECONDS,
  };
}

export function createBotAccessScopeEditRequest(
  db: Db,
  caller: Pick<KeyActor, "id" | "keyId">,
  input: { scope: BotAccessScopeInput },
  options: BotAccessOptions = {},
): BotAccessRequestCreated {
  const createdAt = nowDate(options);
  const expiresAt = new Date(createdAt.getTime() + BOT_ACCESS_TTL_MS);

  const created = db.transaction(
    (tx) => {
      const liveKey = tx
        .select({ id: apiKey.id, revokedAt: apiKey.revokedAt })
        .from(apiKey)
        .where(eq(apiKey.id, caller.keyId))
        .get();
      if (!liveKey || liveKey.revokedAt) {
        throw new ConflictError("this API key has been revoked");
      }
      const requestedScope = withCurrentMessaging(
        tx,
        caller.keyId,
        canonicalScopeSpec(tx, input.scope),
      );
      return insertRequestWithCode(tx, options, (userCode, pollTokenHash) => ({
        kind: "scope_edit",
        status: "pending",
        userCode,
        pollTokenHash,
        actorId: caller.id,
        apiKeyId: caller.keyId,
        requestedScope,
        expiresAt,
        createdAt,
      }));
    },
    { behavior: "immediate" },
  );

  return {
    id: created.id,
    kind: "scope_edit",
    userCode: created.userCode,
    ...approvalUrls(created.id, options.publicUrl),
    pollToken: created.pollToken,
    expiresAt,
    pollIntervalSeconds: BOT_ACCESS_POLL_INTERVAL_SECONDS,
  };
}

export function getBotAccessRequestForOwner(
  db: Db,
  id: string,
  options: BotAccessOptions = {},
): BotAccessOwnerRequest {
  const row = db
    .select()
    .from(botAccessRequest)
    .where(eq(botAccessRequest.id, id))
    .get();
  if (!row) throw new NotFoundError(`no bot access request ${id}`);
  return ownerViewFromRow(db, row, nowDate(options));
}

export function approveBotAccessRequest(
  db: Db,
  input: {
    id: string;
    ownerActorId: string;
    userCode: string;
    name?: string;
    scope?: BotAccessScopeInput;
  },
  options: BotAccessOptions = {},
): BotAccessOwnerRequest {
  const now = nowDate(options);
  // A wrong code counts on the request and the fifth denies it, both in this
  // write; the mismatch error is thrown only after that write commits.
  const approved = db.transaction(
    (tx) => {
      const row = tx
        .select()
        .from(botAccessRequest)
        .where(eq(botAccessRequest.id, input.id))
        .get();
      if (!row) throw new NotFoundError(`no bot access request ${input.id}`);
      if (row.status !== "pending") {
        throw new ConflictError(
          `bot access request has already been ${row.status}`,
        );
      }
      if (row.expiresAt.getTime() <= now.getTime()) {
        throw new GoneError("bot access request has expired", "expired");
      }

      // only a request an invite approved has no code, and it is never pending
      if (!userCodeMatches(input.userCode, row.userCode as string)) {
        const attempts = Math.min(
          row.failedCodeAttempts + 1,
          BOT_ACCESS_MAX_FAILED_CODE_ATTEMPTS,
        );
        tx.update(botAccessRequest)
          .set(
            attempts >= BOT_ACCESS_MAX_FAILED_CODE_ATTEMPTS
              ? {
                  failedCodeAttempts: attempts,
                  status: "denied",
                  decidedByActorId: null,
                  decidedAt: now,
                }
              : { failedCodeAttempts: attempts },
          )
          .where(eq(botAccessRequest.id, row.id))
          .run();
        return null;
      }

      const canonical = canonicalScopeSpec(
        tx,
        input.scope ?? row.requestedScope,
      );
      const approvedScope =
        row.kind === "signup"
          ? withSignupMessagingDefault(canonical)
          : withCurrentMessaging(tx, row.apiKeyId as string, canonical);

      let approvedName: string | null = null;
      if (row.kind === "signup") {
        const candidateName = nonEmptyTrimmed(
          input.name ?? (row.requestedName as string),
          "name",
        );
        const twin = tx
          .select({ id: actor.id, displayName: actor.displayName })
          .from(actor)
          .where(
            and(
              eq(actor.kind, "bot"),
              sql`lower(${actor.displayName}) = lower(${candidateName})`,
            ),
          )
          .get();
        if (twin) {
          throw new ConflictError(
            `a bot named "${twin.displayName}" already exists (${twin.id}): pick another name before approving`,
          );
        }
        if (row.requestedLabel !== null) {
          const holder = tx
            .select({
              id: actor.id,
              displayName: actor.displayName,
              label: actor.label,
            })
            .from(actor)
            .where(
              and(eq(actor.kind, "bot"), eq(actor.label, row.requestedLabel)),
            )
            .get();
          if (holder) {
            throw new ConflictError(
              `label "${holder.label}" is already on bot "${holder.displayName}" (${holder.id}). Ask the bot to start a new request with a different agent ID or without one.`,
            );
          }
        }
        approvedName = candidateName;
      } else {
        if (input.name !== undefined) {
          throw new ValidationError(
            "name cannot be changed when approving a scope_edit request",
          );
        }
        replaceKeyScopeTx(
          tx,
          row.apiKeyId as string,
          scopeSpecToKeyInput(approvedScope),
        );
      }

      const updated = tx
        .update(botAccessRequest)
        .set({
          status: "approved",
          approvedName,
          approvedScope,
          decidedByActorId: input.ownerActorId,
          decidedAt: now,
        })
        .where(eq(botAccessRequest.id, row.id))
        .returning()
        .get();

      return ownerViewFromRow(tx, updated, now);
    },
    { behavior: "immediate" },
  );
  if (approved === null) throw invalidUserCode();
  return approved;
}

export function denyBotAccessRequest(
  db: Db,
  input: { id: string; ownerActorId: string },
  options: BotAccessOptions = {},
): BotAccessOwnerRequest {
  const now = nowDate(options);
  return db.transaction(
    (tx) => {
      const row = tx
        .select()
        .from(botAccessRequest)
        .where(eq(botAccessRequest.id, input.id))
        .get();
      if (!row) throw new NotFoundError(`no bot access request ${input.id}`);
      if (row.status !== "pending") {
        throw new ConflictError(
          `bot access request has already been ${row.status}`,
        );
      }
      if (row.expiresAt.getTime() <= now.getTime()) {
        throw new GoneError("bot access request has expired", "expired");
      }

      const updated = tx
        .update(botAccessRequest)
        .set({
          status: "denied",
          decidedByActorId: input.ownerActorId,
          decidedAt: now,
        })
        .where(eq(botAccessRequest.id, row.id))
        .returning()
        .get();

      return ownerViewFromRow(tx, updated, now);
    },
    { behavior: "immediate" },
  );
}

export function pollBotAccessRequest(
  db: Db,
  input: { id: string; pollToken: string },
  options: BotAccessOptions = {},
): BotAccessPollResult {
  const now = nowDate(options);
  const initial = db
    .select()
    .from(botAccessRequest)
    .where(eq(botAccessRequest.id, input.id))
    .get();
  if (!initial || !verifyPollToken(input.pollToken, initial.pollTokenHash)) {
    throw new NotFoundError("bot access request not found");
  }
  if (initial.status === "claimed") {
    throw new GoneError(
      "this bot access request has already been claimed",
      "already_claimed",
    );
  }
  if (initial.status === "denied") {
    return { status: "denied" };
  }
  if (claimHasLapsed(initial, now)) {
    return { status: "expired" };
  }
  if (initial.status === "pending") {
    return { status: "pending", expiresAt: initial.expiresAt };
  }

  return db.transaction(
    (tx) => {
      const row = tx
        .select()
        .from(botAccessRequest)
        .where(eq(botAccessRequest.id, input.id))
        .get();
      if (!row || !verifyPollToken(input.pollToken, row.pollTokenHash)) {
        throw new NotFoundError("bot access request not found");
      }
      if (row.status === "claimed") {
        throw new GoneError(
          "this bot access request has already been claimed",
          "already_claimed",
        );
      }
      if (row.status === "denied") {
        return { status: "denied" as const };
      }
      if (claimHasLapsed(row, now)) {
        return { status: "expired" as const };
      }
      if (row.status === "pending") {
        return { status: "pending" as const, expiresAt: row.expiresAt };
      }

      const approvedScope = row.approvedScope as BotAccessScopeSpec;
      const scope = scopeSpecToView(tx, approvedScope);

      if (row.kind === "signup") {
        const created = createBotTx(tx, row.approvedName as string, {
          label: row.requestedLabel ?? undefined,
          title: row.requestedTitle ?? undefined,
          scope: scopeSpecToKeyInput(approvedScope),
        });
        tx.update(botAccessRequest)
          .set({
            status: "claimed",
            claimedAt: now,
            actorId: created.actor.id,
          })
          .where(eq(botAccessRequest.id, row.id))
          .run();
        return {
          status: "approved" as const,
          kind: "signup" as const,
          key: created.key,
          bot: {
            id: created.actor.id,
            name: created.actor.displayName,
            label: created.actor.label,
            title: created.actor.title,
          },
          scope,
        };
      }

      tx.update(botAccessRequest)
        .set({ status: "claimed", claimedAt: now })
        .where(eq(botAccessRequest.id, row.id))
        .run();
      const existingBot = tx
        .select()
        .from(actor)
        .where(eq(actor.id, row.actorId as string))
        .get();
      if (!existingBot) {
        throw new NotFoundError("bot actor not found");
      }
      return {
        status: "approved" as const,
        kind: "scope_edit" as const,
        bot: {
          id: existingBot.id,
          name: existingBot.displayName,
          label: existingBot.label,
          title: existingBot.title,
        },
        scope,
      };
    },
    { behavior: "immediate" },
  );
}
