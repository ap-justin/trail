import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import type {
  BotAccessScopeInput,
  BotAccessScopeView,
} from "../../shared/schemas.js";
import type { Db } from "../db/client.js";
import {
  type ApiKeyAction,
  actor,
  actorPhoto,
  apiKey,
  apiKeyActions,
  type BotAccessRequestKind,
  type BotAccessRequestStatus,
  type BotAccessScopeSpec,
  botAccessRequest,
  type MessagingMode,
  type MessagingPeerScope,
  type ProductKind,
  product,
  project,
  projectProduct,
  serverInvite,
} from "../db/schema.js";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "./errors.js";
import {
  andList,
  createBotTx,
  type KeyActor,
  type KeyScope,
  type KeyScopeInput,
  liveKeyScope,
  messagingBotIds,
  replaceKeyScopeTx,
  scopeView,
  validateKeyScope,
} from "./keys.js";
import { photoUrl, photoUrlOf } from "./photos.js";
import { currentKeys } from "./product-keys.js";
import type { Tx } from "./tx.js";
import { validBotTitle } from "./validate.js";

export const BOT_ACCESS_TTL_MS = 10 * 60_000;
// One signup can poll for the full ten minutes within the 120-poll IP limit.
export const BOT_ACCESS_POLL_INTERVAL_SECONDS = 5;
/** Wrong verification codes on one request before it denies itself; the row's check caps the counter at this too. */
export const BOT_ACCESS_MAX_FAILED_CODE_ATTEMPTS = 5;
/** Days an invite lasts when its request names none. */
export const SERVER_INVITE_DEFAULT_TTL_DAYS = 30;
export const SERVER_INVITE_MAX_TTL_DAYS = 365;
export const SERVER_INVITE_NAME_MAX = 80;
const DAY_MS = 24 * 60 * 60_000;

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
    /** Takes a slot; the returned function gives it back, once, while its window is still the open one. */
    take(key: string): () => void {
      const current = now();
      let w = open(key, current);
      if (w) w.count++;
      else {
        w = { opened: current, count: 1 };
        windows.set(key, w);
      }
      if (windows.size > 10_000) {
        for (const [k, v] of windows) {
          if (current - v.opened >= windowMs) windows.delete(k);
        }
      }
      const taken = w;
      let returned = false;
      return () => {
        if (returned || windows.get(key) !== taken) return;
        returned = true;
        taken.count--;
      };
    },
  };
}

export type BotAccessOptions = {
  now?: () => Date;
  publicUrl?: string;
  generateUserCode?: () => string;
};

type BotAccessRequestCreatedBase = {
  id: string;
  kind: BotAccessRequestKind;
  pollToken: string;
  expiresAt: Date;
  pollIntervalSeconds: number;
};

/** A request waiting for the owner to approve it with its code. */
export type BotAccessRequestPending = BotAccessRequestCreatedBase & {
  status: "pending";
  userCode: string;
  approvalPath: string;
  approvalUrl: string;
  invite: null;
};

/** A request an invite approved at once: no code, nothing for the owner to open. */
export type BotAccessRequestInvited = BotAccessRequestCreatedBase & {
  status: "approved";
  userCode: null;
  approvalPath: null;
  approvalUrl: null;
  invite: { id: string; name: string };
};

export type BotAccessRequestCreated =
  | BotAccessRequestPending
  | BotAccessRequestInvited;

/** The settings an invite request asks for, as the owner may edit them before approving. */
export type ServerInviteSettings = {
  name: string;
  maxBots: number | null;
  expiresInDays: number;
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
    photoUrl: string | null;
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
  availableBots: {
    id: string;
    name: string;
    title: string | null;
    photoUrl: string | null;
  }[];
  /** the invite that approved this request, or for an invite request, the one it minted */
  invite: { id: string; name: string } | null;
  /** for an invite request, the invite it asks for */
  inviteSettings: ServerInviteSettings | null;
};

export type BotAccessPollResult =
  | { status: "pending"; expiresAt: Date }
  | { status: "denied" }
  | { status: "expired" }
  | {
      status: "approved";
      kind: "signup" | "scope_edit";
      key?: string;
      bot: {
        id: string;
        name: string;
        label: string | null;
        title: string | null;
      };
      scope: BotAccessScopeView;
    }
  | { status: "approved"; kind: "invite"; invite: ClaimedServerInvite };

/** An invite as its request's one claim returns it: the only time its token is shown. */
export type ClaimedServerInvite = {
  id: string;
  name: string;
  token: string;
  tokenPrefix: string;
  expiresAt: Date;
  maxBots: number | null;
  ceiling: BotAccessScopeView;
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

/** A stored scope with its products under the keys they have now: one may have been renamed since. */
const currentSpec = (
  db: Db | Tx,
  spec: BotAccessScopeSpec,
): BotAccessScopeSpec =>
  spec.products ? { ...spec, products: currentKeys(db, spec.products) } : spec;

export function scopeSpecToView(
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
  const { products = null } = currentSpec(db, spec);
  const projects = products === null ? null : (spec.projects ?? []);
  return {
    products,
    projects,
    actions: spec.actions ?? null,
    messaging,
  };
}

/** A live key's scope as a stored one: products by key, projects by slug, messaging bots by actor id. */
function keyScopeSpec(scope: KeyScope): BotAccessScopeSpec {
  const messaging = scope.messaging && {
    ...scope.messaging,
    bots: scope.messaging.bots.map((b) => b.id),
  };
  if (scope.inboxOnly) return { inboxOnly: true, messaging };
  return {
    products: scope.products?.map((p) => p.key) ?? null,
    projects: scope.products && scope.projects.map((p) => p.slug),
    actions: scope.actions,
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
  return { ...spec, messaging: keyScopeSpec(live).messaging };
}

/** A signup or invite ceiling that named no messaging sends to scoped peers only, unless its scope is unrestricted. */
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

type NormalScope = {
  inboxOnly: boolean;
  products: string[] | null;
  projects: string[] | null;
  actions: ApiKeyAction[] | null;
  messaging: { mode: MessagingMode; peers: MessagingPeerScope; bots: string[] };
};

/** A stored scope with its defaults spelled out: messaging send to all when left out, bots A to Z. */
function normalScope(spec: BotAccessScopeSpec): NormalScope {
  const products = spec.products ?? null;
  return {
    inboxOnly: spec.inboxOnly === true,
    products,
    projects: products === null ? null : (spec.projects ?? []),
    actions: spec.actions ?? null,
    messaging: {
      mode: spec.messaging?.mode ?? "send",
      peers: spec.messaging?.peers ?? "all",
      bots: [...(spec.messaging?.bots ?? [])].sort(),
    },
  };
}

function specOf(scope: NormalScope): BotAccessScopeSpec {
  return scope.inboxOnly
    ? { inboxOnly: true, messaging: scope.messaging }
    : {
        products: scope.products,
        projects: scope.projects,
        actions: scope.actions,
        messaging: scope.messaging,
      };
}

const messagingModeRank: Record<MessagingMode, number> = {
  off: 0,
  reply_only: 1,
  send: 2,
};

/**
 * The part of `requested` inside `ceiling`, both stored scopes (products by
 * key, projects by slug, messaging bots by actor id). A project is inside
 * only when the ceiling lists its slug. A clip that leaves no product and no
 * project, or no action, is inbox-only: never unrestricted. A request is
 * inside the ceiling when it clips to itself (`sameScope`).
 */
export function clipScope(
  requested: BotAccessScopeSpec,
  ceiling: BotAccessScopeSpec,
): BotAccessScopeSpec {
  const want = normalScope(requested);
  const cap = normalScope(ceiling);
  const messaging: NormalScope["messaging"] =
    cap.messaging.peers === "all"
      ? { ...want.messaging }
      : {
          mode: want.messaging.mode,
          peers: "scoped",
          bots:
            want.messaging.peers === "all"
              ? cap.messaging.bots
              : want.messaging.bots.filter((b) =>
                  cap.messaging.bots.includes(b),
                ),
        };
  if (
    messagingModeRank[cap.messaging.mode] < messagingModeRank[messaging.mode]
  ) {
    messaging.mode = cap.messaging.mode;
  }
  const inboxOnly = specOf({ ...want, inboxOnly: true, messaging });
  if (want.inboxOnly || cap.inboxOnly) return inboxOnly;

  let products = want.products;
  let projects = want.projects;
  if (cap.products !== null) {
    const capProjects = cap.projects ?? [];
    if (want.products === null) {
      products = cap.products;
      projects = capProjects;
    } else {
      products = want.products.filter((p) => cap.products?.includes(p));
      projects = (want.projects ?? []).filter((p) => capProjects.includes(p));
    }
    if (products.length === 0 && projects.length === 0) return inboxOnly;
  }

  const actions =
    cap.actions === null
      ? want.actions
      : want.actions === null
        ? cap.actions
        : want.actions.filter((a) => cap.actions?.includes(a));
  if (actions !== null && actions.length === 0) return inboxOnly;

  return specOf({ inboxOnly: false, products, projects, actions, messaging });
}

/** Whether two stored scopes grant the same, defaults spelled out. */
export function sameScope(a: BotAccessScopeSpec, b: BotAccessScopeSpec) {
  const key = (spec: BotAccessScopeSpec) =>
    JSON.stringify(specOf(normalScope(spec)));
  return key(a) === key(b);
}

/**
 * What a scope outside `ceiling` grants beyond it, in words, for a refusal.
 * Each part is clipped alone, since a whole clip can fall back to inbox-only.
 */
function widerParts(
  db: Db | Tx,
  scope: BotAccessScopeSpec,
  ceiling: BotAccessScopeSpec,
): string[] {
  const open: BotAccessScopeSpec = {
    products: null,
    projects: null,
    actions: null,
  };
  const wider: string[] = [];
  const beyond = <T extends string>(
    noun: string,
    has: T[] | null | undefined,
    kept: T[] | null | undefined,
  ) => {
    const extra = has?.filter((v) => !kept?.includes(v)) ?? [];
    if (extra.length > 0) {
      wider.push(`${noun}${extra.length === 1 ? "" : "s"} ${andList(extra)}`);
    }
  };

  if (ceiling.inboxOnly && !scope.inboxOnly) {
    wider.push("products, projects and actions (the invite is inbox only)");
  } else if (!scope.inboxOnly) {
    if (scope.products === null && ceiling.products != null) {
      wider.push("every product");
    } else {
      const reach = clipScope(scope, {
        ...open,
        products: ceiling.products,
        projects: ceiling.projects,
      });
      beyond("product", scope.products, reach.products);
      beyond("project", scope.projects, reach.projects);
    }
    if (scope.actions === null && ceiling.actions != null) {
      wider.push("every action");
    } else {
      const acts = clipScope(scope, { ...open, actions: ceiling.actions });
      beyond("action", scope.actions, acts.actions);
    }
  }

  const has = scopeSpecToView(db, scope).messaging;
  const kept = scopeSpecToView(
    db,
    clipScope(scope, { ...open, messaging: ceiling.messaging }),
  ).messaging;
  if (has.mode !== kept.mode) wider.push(`messaging mode ${has.mode}`);
  if (has.peers !== kept.peers) wider.push("messaging any bot");
  else beyond("messaging bot", has.bots, kept.bots);
  return wider;
}

// trail_inv_<8 hex prefix>_<43 base64url chars of 32 random bytes>, like a key's shape
const inviteTokenPattern = /^trail_inv_([0-9a-f]{8})_[A-Za-z0-9_-]{43}$/;

function newInviteToken(): { token: string; prefix: string } {
  const prefix = randomBytes(4).toString("hex");
  return {
    prefix,
    token: `trail_inv_${prefix}_${randomBytes(32).toString("base64url")}`,
  };
}

type ServerInviteRow = typeof serverInvite.$inferSelect;

/** The invite this token is; unknown, malformed or mismatched is one 401. */
function inviteByToken(tx: Tx, token: string): ServerInviteRow {
  const prefix = inviteTokenPattern.exec(token.trim())?.[1];
  const row =
    prefix === undefined
      ? undefined
      : tx
          .select()
          .from(serverInvite)
          .where(eq(serverInvite.tokenPrefix, prefix))
          .get();
  if (!row || !verifyPollToken(token.trim(), row.tokenHash)) {
    throw new UnauthorizedError(
      "this invite token is not valid: ask the owner for a new invite, or sign up without one",
      "invalid_invite",
    );
  }
  return row;
}

/** Revoked first, then expired: the reasons an invite approves nothing. */
function inviteRefusal(invite: ServerInviteRow, now: Date): GoneError | null {
  if (invite.revokedAt) {
    return new GoneError(
      `invite "${invite.name}" has been revoked: ask the owner for a new one, or sign up without one`,
      "invite_revoked",
    );
  }
  if (invite.expiresAt.getTime() <= now.getTime()) {
    return new GoneError(
      `invite "${invite.name}" has expired: ask the owner for a new one, or sign up without one`,
      "invite_expired",
    );
  }
  return null;
}

/**
 * Joins that hold a place under an invite's bot limit: signups it approved
 * that were claimed (a revoked bot still counts), or wait in their claim window.
 */
export function inviteJoinedCount(
  db: Db | Tx,
  inviteId: string,
  now: Date,
): number {
  const counted = db
    .select({ n: sql<number>`count(*)` })
    .from(botAccessRequest)
    .where(
      and(
        eq(botAccessRequest.inviteId, inviteId),
        eq(botAccessRequest.kind, "signup"),
        or(
          eq(botAccessRequest.status, "claimed"),
          and(
            eq(botAccessRequest.status, "approved"),
            gt(botAccessRequest.expiresAt, now),
          ),
        ),
      ),
    )
    .get();
  return counted?.n ?? 0;
}

function inviteName(raw: string): string {
  const name = nonEmptyTrimmed(raw, "invite name");
  if (name.length > SERVER_INVITE_NAME_MAX) {
    throw new ValidationError(
      `invite name must be at most ${SERVER_INVITE_NAME_MAX} characters`,
    );
  }
  return name;
}

export function validInviteMaxBots(raw: number | null): number | null {
  if (raw !== null && (!Number.isInteger(raw) || raw < 1)) {
    throw new ValidationError(
      "maxBots must be a whole number of at least 1, or null for no limit",
    );
  }
  return raw;
}

function inviteTtlDays(raw: number): number {
  if (!Number.isInteger(raw) || raw < 1 || raw > SERVER_INVITE_MAX_TTL_DAYS) {
    throw new ValidationError(
      `expiresInDays must be a whole number from 1 to ${SERVER_INVITE_MAX_TTL_DAYS}`,
    );
  }
  return raw;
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
      ? currentKeys(tx, input.products as string[])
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
          photoUrl: photoUrlOf(db, claimedActor.id),
          keyPrefix: null,
          currentScope: null,
        }
      : {
          id: null,
          name: row.approvedName ?? (row.requestedName as string),
          label: row.requestedLabel,
          title: row.requestedTitle,
          photoUrl: null,
          keyPrefix: null,
          currentScope: null,
        };
  } else if (row.kind === "invite") {
    // an invite request names the invite, not a bot
    bot = {
      id: null,
      name: row.approvedName ?? (row.requestedName as string),
      label: null,
      title: null,
      photoUrl: null,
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
      photoUrl: targetActor ? photoUrlOf(db, targetActor.id) : null,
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
    .select({
      id: actor.id,
      name: actor.displayName,
      title: actor.title,
      photoHash: actorPhoto.hash,
    })
    .from(actor)
    .leftJoin(actorPhoto, eq(actorPhoto.actorId, actor.id))
    .where(eq(actor.kind, "bot"))
    .orderBy(asc(actor.displayName))
    .all()
    .map(({ photoHash, ...bot }) => ({
      ...bot,
      photoUrl: photoUrl(bot.id, photoHash),
    }));

  const expired =
    (row.status === "pending" || row.status === "approved") &&
    claimHasLapsed(row, now);

  const invite = row.inviteId
    ? (db
        .select({ id: serverInvite.id, name: serverInvite.name })
        .from(serverInvite)
        .where(eq(serverInvite.id, row.inviteId))
        .get() ?? null)
    : null;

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
    invite,
    inviteSettings:
      row.kind === "invite"
        ? {
            name: row.approvedName ?? (row.requestedName as string),
            maxBots: row.inviteMaxBots,
            expiresInDays: row.inviteTtlDays as number,
          }
        : null,
  };
}

/**
 * A name or label a new bot cannot take: one a bot holds, or one a signup
 * holds while it waits, decided, for its claim.
 */
function assertBotNameFree(
  tx: Tx,
  name: string,
  label: string | null,
  now: Date,
): void {
  const twin = tx
    .select({ id: actor.id, displayName: actor.displayName })
    .from(actor)
    .where(
      and(
        eq(actor.kind, "bot"),
        sql`lower(${actor.displayName}) = lower(${name})`,
      ),
    )
    .get();
  if (twin) {
    throw new ConflictError(
      `a bot named "${twin.displayName}" already exists, and bot names match ignoring the case of A-Z: pick another name`,
    );
  }
  if (label !== null) {
    const holder = tx
      .select({ displayName: actor.displayName })
      .from(actor)
      .where(and(eq(actor.kind, "bot"), eq(actor.label, label)))
      .get();
    if (holder) {
      throw new ConflictError(
        `label "${label}" is already on bot "${holder.displayName}": pick another agent ID or leave it out`,
      );
    }
  }
  const waiting = tx
    .select({
      approvedName: botAccessRequest.approvedName,
      requestedLabel: botAccessRequest.requestedLabel,
    })
    .from(botAccessRequest)
    .where(
      and(
        eq(botAccessRequest.kind, "signup"),
        eq(botAccessRequest.status, "approved"),
        gt(botAccessRequest.expiresAt, now),
        or(
          sql`lower(${botAccessRequest.approvedName}) = lower(${name})`,
          label === null ? sql`0` : eq(botAccessRequest.requestedLabel, label),
        ),
      ),
    )
    .get();
  if (waiting) {
    throw new ConflictError(
      waiting.approvedName?.toLowerCase() === name.toLowerCase()
        ? `a bot named "${waiting.approvedName}" is about to join: pick another name`
        : `label "${label}" is taken by a bot about to join: pick another agent ID or leave it out`,
    );
  }
}

function newPollToken() {
  const pollToken = randomBytes(32).toString("base64url");
  return { pollToken, pollTokenHash: sha256Hex(pollToken) };
}

type BotAccessSignupInput = {
  name: string;
  label?: string;
  title?: string;
  scope?: BotAccessScopeInput;
  /** a server invite's token: the request is approved at once, clipped to the invite */
  inviteToken?: string;
};

export function createBotAccessSignupRequest(
  db: Db,
  input: BotAccessSignupInput & { inviteToken?: undefined },
  options?: BotAccessOptions,
): BotAccessRequestPending;
export function createBotAccessSignupRequest(
  db: Db,
  input: BotAccessSignupInput,
  options?: BotAccessOptions,
): BotAccessRequestCreated;
export function createBotAccessSignupRequest(
  db: Db,
  input: BotAccessSignupInput,
  options: BotAccessOptions = {},
): BotAccessRequestCreated {
  const requestedName = nonEmptyTrimmed(input.name, "name");
  const requestedLabel =
    input.label === undefined ? null : nonEmptyTrimmed(input.label, "label");
  const requestedTitle =
    input.title === undefined ? null : validBotTitle(input.title);
  const createdAt = nowDate(options);
  const expiresAt = new Date(createdAt.getTime() + BOT_ACCESS_TTL_MS);
  const inviteToken = input.inviteToken;

  if (inviteToken !== undefined) {
    const joined = db.transaction(
      (tx) => {
        const invite = inviteByToken(tx, inviteToken);
        const refusal = inviteRefusal(invite, createdAt);
        if (refusal) throw refusal;
        if (
          invite.maxBots !== null &&
          inviteJoinedCount(tx, invite.id, createdAt) >= invite.maxBots
        ) {
          throw new ConflictError(
            `invite "${invite.name}" is full: ask the owner to raise its bot limit, or sign up without it`,
            "invite_full",
          );
        }
        const requestedScope = withSignupMessagingDefault(
          canonicalScopeSpec(tx, input.scope ?? { inboxOnly: true }),
        );
        assertBotNameFree(tx, requestedName, requestedLabel, createdAt);
        const { pollToken, pollTokenHash } = newPollToken();
        const inserted = tx
          .insert(botAccessRequest)
          .values({
            kind: "signup",
            status: "approved",
            userCode: null,
            pollTokenHash,
            requestedName,
            requestedLabel,
            requestedTitle,
            requestedScope,
            approvedName: requestedName,
            approvedScope: clipScope(
              requestedScope,
              currentSpec(tx, invite.ceiling),
            ),
            decidedByActorId: null,
            decidedAt: createdAt,
            inviteId: invite.id,
            expiresAt,
            createdAt,
          })
          .returning({ id: botAccessRequest.id })
          .get();
        return {
          id: inserted.id,
          pollToken,
          invite: { id: invite.id, name: invite.name },
        };
      },
      { behavior: "immediate" },
    );
    return {
      id: joined.id,
      kind: "signup",
      status: "approved",
      userCode: null,
      approvalPath: null,
      approvalUrl: null,
      pollToken: joined.pollToken,
      expiresAt,
      pollIntervalSeconds: BOT_ACCESS_POLL_INTERVAL_SECONDS,
      invite: joined.invite,
    };
  }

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
    status: "pending",
    userCode: created.userCode,
    ...approvalUrls(created.id, options.publicUrl),
    pollToken: created.pollToken,
    expiresAt,
    pollIntervalSeconds: BOT_ACCESS_POLL_INTERVAL_SECONDS,
    invite: null,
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
        .select({
          id: apiKey.id,
          revokedAt: apiKey.revokedAt,
          inviteId: apiKey.inviteId,
        })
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

      // a key that joined through a live invite moves freely inside its
      // ceiling; the invite's bot limit counts joins, not edits
      const invite = liveKey.inviteId
        ? tx
            .select()
            .from(serverInvite)
            .where(eq(serverInvite.id, liveKey.inviteId))
            .get()
        : undefined;
      if (
        invite &&
        !inviteRefusal(invite, createdAt) &&
        sameScope(
          requestedScope,
          clipScope(requestedScope, currentSpec(tx, invite.ceiling)),
        )
      ) {
        replaceKeyScopeTx(
          tx,
          caller.keyId,
          scopeSpecToKeyInput(requestedScope),
        );
        const { pollToken, pollTokenHash } = newPollToken();
        const inserted = tx
          .insert(botAccessRequest)
          .values({
            kind: "scope_edit",
            status: "approved",
            userCode: null,
            pollTokenHash,
            actorId: caller.id,
            apiKeyId: caller.keyId,
            requestedScope,
            approvedScope: requestedScope,
            decidedByActorId: null,
            decidedAt: createdAt,
            inviteId: invite.id,
            expiresAt,
            createdAt,
          })
          .returning({ id: botAccessRequest.id })
          .get();
        return {
          id: inserted.id,
          userCode: null,
          pollToken,
          invite: { id: invite.id, name: invite.name },
        };
      }

      const pending = insertRequestWithCode(
        tx,
        options,
        (userCode, pollTokenHash) => ({
          kind: "scope_edit",
          status: "pending",
          userCode,
          pollTokenHash,
          actorId: caller.id,
          apiKeyId: caller.keyId,
          requestedScope,
          expiresAt,
          createdAt,
        }),
      );
      return { ...pending, invite: null };
    },
    { behavior: "immediate" },
  );

  if (created.userCode === null) {
    return {
      id: created.id,
      kind: "scope_edit",
      status: "approved",
      userCode: null,
      approvalPath: null,
      approvalUrl: null,
      pollToken: created.pollToken,
      expiresAt,
      pollIntervalSeconds: BOT_ACCESS_POLL_INTERVAL_SECONDS,
      invite: created.invite,
    };
  }
  return {
    id: created.id,
    kind: "scope_edit",
    status: "pending",
    userCode: created.userCode,
    ...approvalUrls(created.id, options.publicUrl),
    pollToken: created.pollToken,
    expiresAt,
    pollIntervalSeconds: BOT_ACCESS_POLL_INTERVAL_SECONDS,
    invite: null,
  };
}

/**
 * Asks the owner for a server invite: the same code flow as a signup, and
 * the claim returns the invite's token once instead of a key. The scope is
 * the ceiling every key that joins through the invite is clipped to.
 */
export function createServerInviteRequest(
  db: Db,
  input: {
    invite: { name: string; maxBots?: number | null; expiresInDays?: number };
    scope: BotAccessScopeInput;
  },
  options: BotAccessOptions = {},
): BotAccessRequestPending {
  const requestedName = inviteName(input.invite.name);
  const inviteMaxBots = validInviteMaxBots(input.invite.maxBots ?? null);
  const ttlDays = inviteTtlDays(
    input.invite.expiresInDays ?? SERVER_INVITE_DEFAULT_TTL_DAYS,
  );
  const createdAt = nowDate(options);
  const expiresAt = new Date(createdAt.getTime() + BOT_ACCESS_TTL_MS);

  const created = db.transaction(
    (tx) => {
      const requestedScope = withSignupMessagingDefault(
        canonicalScopeSpec(tx, input.scope),
      );
      return insertRequestWithCode(tx, options, (userCode, pollTokenHash) => ({
        kind: "invite",
        status: "pending",
        userCode,
        pollTokenHash,
        requestedName,
        requestedScope,
        inviteMaxBots,
        inviteTtlDays: ttlDays,
        expiresAt,
        createdAt,
      }));
    },
    { behavior: "immediate" },
  );

  return {
    id: created.id,
    kind: "invite",
    status: "pending",
    userCode: created.userCode,
    ...approvalUrls(created.id, options.publicUrl),
    pollToken: created.pollToken,
    expiresAt,
    pollIntervalSeconds: BOT_ACCESS_POLL_INTERVAL_SECONDS,
    invite: null,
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
    /** for an invite request: the invite's settings, each one left out kept as asked */
    invite?: { name?: string; maxBots?: number | null; expiresInDays?: number };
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

      if (input.invite !== undefined && row.kind !== "invite") {
        throw new ValidationError(
          `invite settings apply only to an invite request, not a ${row.kind}`,
        );
      }

      const canonical = canonicalScopeSpec(
        tx,
        input.scope ?? row.requestedScope,
      );
      let approvedScope = canonical;
      let approvedName: string | null = null;
      let inviteSettings: {
        inviteMaxBots?: number | null;
        inviteTtlDays?: number;
      } = {};
      if (row.kind === "signup") {
        approvedScope = withSignupMessagingDefault(canonical);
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
      } else if (row.kind === "invite") {
        approvedScope = withSignupMessagingDefault(canonical);
        if (input.name !== undefined) {
          throw new ValidationError(
            "an invite request has no bot name: rename the invite with invite.name",
          );
        }
        approvedName = inviteName(
          input.invite?.name ?? (row.requestedName as string),
        );
        inviteSettings = {
          ...(input.invite?.maxBots !== undefined
            ? { inviteMaxBots: validInviteMaxBots(input.invite.maxBots) }
            : {}),
          ...(input.invite?.expiresInDays !== undefined
            ? { inviteTtlDays: inviteTtlDays(input.invite.expiresInDays) }
            : {}),
        };
      } else {
        if (input.name !== undefined) {
          throw new ValidationError(
            "name cannot be changed when approving a scope_edit request",
          );
        }
        approvedScope = withCurrentMessaging(
          tx,
          row.apiKeyId as string,
          canonical,
        );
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
          ...inviteSettings,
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

function isInvitePrefixCollision(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    err.code === "SQLITE_CONSTRAINT_UNIQUE" &&
    err.message.includes("token_prefix")
  );
}

/** Mints the invite an invite request asked for; its token leaves here once and only its hash stays. */
function mintServerInviteTx(
  tx: Tx,
  row: typeof botAccessRequest.$inferSelect,
  now: Date,
): ClaimedServerInvite {
  const ceiling = row.approvedScope as BotAccessScopeSpec;
  const expiresAt = new Date(
    now.getTime() + (row.inviteTtlDays as number) * DAY_MS,
  );
  for (let attempt = 0; attempt < 8; attempt++) {
    const { token, prefix } = newInviteToken();
    try {
      const created = tx
        .insert(serverInvite)
        .values({
          name: row.approvedName as string,
          tokenPrefix: prefix,
          tokenHash: sha256Hex(token),
          ceiling,
          maxBots: row.inviteMaxBots,
          expiresAt,
          createdByActorId: row.decidedByActorId as string,
          createdAt: now,
        })
        .returning({ id: serverInvite.id, name: serverInvite.name })
        .get();
      return {
        id: created.id,
        name: created.name,
        token,
        tokenPrefix: prefix,
        expiresAt,
        maxBots: row.inviteMaxBots,
        ceiling: scopeSpecToView(tx, ceiling),
      };
    } catch (err) {
      if (isInvitePrefixCollision(err)) continue;
      throw err;
    }
  }
  throw new ConflictError("could not allocate a unique invite token");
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
    (tx): BotAccessPollResult => {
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
        return { status: "denied" };
      }
      if (claimHasLapsed(row, now)) {
        return { status: "expired" };
      }
      if (row.status === "pending") {
        return { status: "pending", expiresAt: row.expiresAt };
      }

      if (row.kind === "invite") {
        const invite = mintServerInviteTx(tx, row, now);
        tx.update(botAccessRequest)
          .set({ status: "claimed", claimedAt: now, inviteId: invite.id })
          .where(eq(botAccessRequest.id, row.id))
          .run();
        return { status: "approved", kind: "invite", invite };
      }

      const approvedScope = row.approvedScope as BotAccessScopeSpec;
      const scope = scopeSpecToView(tx, approvedScope);

      if (row.kind === "signup") {
        // an invite revoked or expired since the join approves nothing more
        const invite =
          row.inviteId === null
            ? undefined
            : tx
                .select()
                .from(serverInvite)
                .where(eq(serverInvite.id, row.inviteId))
                .get();
        const refusal = invite && inviteRefusal(invite, now);
        if (refusal) throw refusal;
        const created = createBotTx(tx, row.approvedName as string, {
          label: row.requestedLabel ?? undefined,
          title: row.requestedTitle ?? undefined,
          scope: scopeSpecToKeyInput(approvedScope),
        });
        if (invite) {
          tx.update(apiKey)
            .set({ inviteId: invite.id })
            .where(eq(apiKey.actorId, created.actor.id))
            .run();
        }
        tx.update(botAccessRequest)
          .set({
            status: "claimed",
            claimedAt: now,
            actorId: created.actor.id,
          })
          .where(eq(botAccessRequest.id, row.id))
          .run();
        return {
          status: "approved",
          kind: "signup",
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
        status: "approved",
        kind: "scope_edit",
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

/**
 * Gives the live key with this prefix the server invite its bot joined
 * through: that of the bot's newest older key holding one, revoked or not. The
 * key's scope must sit inside the invite's ceiling, the bot's own team aside: a
 * joined key limited to products gets that team too, even outside the ceiling.
 * `linked` is false when the key already had the invite.
 */
export function linkKeyInvite(
  db: Db,
  prefix: string,
): {
  actorId: string;
  invite: { id: string; name: string };
  linked: boolean;
} {
  return db.transaction(
    (tx) => {
      const key = tx
        .select({
          id: apiKey.id,
          actorId: apiKey.actorId,
          createdAt: apiKey.createdAt,
          inviteId: apiKey.inviteId,
          rowid: sql<number>`${apiKey}.rowid`,
        })
        .from(apiKey)
        .where(eq(apiKey.prefix, prefix))
        .get();
      if (!key) {
        throw new NotFoundError(
          `no key with prefix ${prefix}: \`trail key list\` shows each key's prefix`,
        );
      }
      const live = liveKeyScope(tx, key.id);
      if (!live) {
        throw new ConflictError(
          `trail_${prefix} is revoked, and only a live key can be linked to an invite`,
        );
      }
      const own = key.inviteId
        ? tx
            .select({ id: serverInvite.id, name: serverInvite.name })
            .from(serverInvite)
            .where(eq(serverInvite.id, key.inviteId))
            .get()
        : undefined;
      const older = tx
        .select({ invite: serverInvite })
        .from(apiKey)
        .innerJoin(serverInvite, eq(serverInvite.id, apiKey.inviteId))
        .where(
          and(
            eq(apiKey.actorId, key.actorId),
            isNotNull(apiKey.inviteId),
            // rowid: two keys minted in one millisecond keep their order
            or(
              lt(apiKey.createdAt, key.createdAt),
              and(
                eq(apiKey.createdAt, key.createdAt),
                sql`${apiKey}.rowid < ${key.rowid}`,
              ),
            ),
          ),
        )
        .orderBy(desc(apiKey.createdAt), desc(sql`${apiKey}.rowid`))
        .get();
      if (own && (!older || older.invite.id === own.id)) {
        return { actorId: key.actorId, invite: own, linked: false };
      }
      if (!older) {
        throw new ConflictError(
          `no older key of the bot that holds trail_${prefix} has a server invite, so there is none to link`,
        );
      }
      const { invite } = older;
      const named = { id: invite.id, name: invite.name };
      if (own) {
        throw new ConflictError(
          `trail_${prefix} already has another invite, "${own.name}" (${own.id}), not "${invite.name}" (${invite.id})`,
        );
      }
      if (invite.revokedAt) {
        throw new ConflictError(
          `invite "${invite.name}" (${invite.id}) is revoked, so no key can be linked to it`,
        );
      }
      const scope = keyScopeSpec(live);
      const ceiling = currentSpec(tx, invite.ceiling);
      if (ceiling.products) {
        const teams = tx
          .select({ key: product.key })
          .from(product)
          .where(
            and(eq(product.ownerId, key.actorId), eq(product.kind, "team")),
          )
          .all();
        ceiling.products = [...ceiling.products, ...teams.map((t) => t.key)];
      }
      if (!sameScope(scope, clipScope(scope, ceiling))) {
        throw new ConflictError(
          `trail_${prefix} reaches more than invite "${invite.name}" (${invite.id}) allows: ${widerParts(tx, scope, ceiling).join("; ")}. Link a narrower key instead: mint one with \`trail key create\``,
        );
      }
      tx.update(apiKey)
        .set({ inviteId: invite.id })
        .where(eq(apiKey.id, key.id))
        .run();
      return { actorId: key.actorId, invite: named, linked: true };
    },
    { behavior: "immediate" },
  );
}
