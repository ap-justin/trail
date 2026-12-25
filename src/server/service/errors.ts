/** Base of the errors the service throws on purpose; `code` is stable for clients to branch on. */
export abstract class ServiceError extends Error {
  abstract readonly code: string;
}

export class ForbiddenError extends ServiceError {
  readonly code = "forbidden";
  override readonly name = "ForbiddenError";
}

/** The key lacks the action the call needs. */
export class ForbiddenActionError extends ServiceError {
  readonly code = "forbidden_action";
  override readonly name = "ForbiddenActionError";
}

/** A key limited to some projects creating a project, or importing one outside them. */
export class ForbiddenScopeError extends ServiceError {
  readonly code = "forbidden_scope";
  override readonly name = "ForbiddenScopeError";
}

/** A credential sent in the body (not the Authorization header) that matches nothing. */
export class UnauthorizedError extends ServiceError {
  override readonly name = "UnauthorizedError";
  constructor(
    message: string,
    readonly code: string = "unauthorized",
  ) {
    super(message);
  }
}

export class NotFoundError extends ServiceError {
  readonly code = "not_found";
  override readonly name = "NotFoundError";
}

export class ValidationError extends ServiceError {
  override readonly name = "ValidationError";
  constructor(
    message: string,
    readonly code: string = "validation_failed",
  ) {
    super(message);
  }
}

/** The resource existed once, then expired or was already claimed. */
export class GoneError extends ServiceError {
  override readonly name = "GoneError";
  constructor(
    message: string,
    readonly code: string = "gone",
  ) {
    super(message);
  }
}

/** The write collides with what already exists: a row holding a unique value, or a count at its limit. */
export class ConflictError extends ServiceError {
  override readonly name = "ConflictError";
  constructor(
    message: string,
    readonly code: string = "conflict",
  ) {
    super(message);
  }
}

/** A reply to a message whose sender asked for none. */
export class NoReplyWantedError extends ServiceError {
  readonly code = "no_reply_wanted";
  override readonly name = "NoReplyWantedError";
}

/** An idempotency key already stored for a different request by the same actor. */
export class IdempotencyKeyReusedError extends ServiceError {
  readonly code = "idempotency_key_reused";
  override readonly name = "IdempotencyKeyReusedError";
}

/** A photo whose bytes are not a PNG, JPEG or WebP. */
export class InvalidImageError extends ServiceError {
  readonly code = "invalid_image";
  override readonly name = "InvalidImageError";
}

/** A value over its size limit that no body limit caught first: a message's text, a file, or a photo sent over MCP or set with the CLI. */
export class PayloadTooLargeError extends ServiceError {
  readonly code = "payload_too_large";
  override readonly name = "PayloadTooLargeError";
}

/** File storage that isn't set up (`files_off`) or isn't answering (`storage_down`). */
export class StorageError extends ServiceError {
  override readonly name = "StorageError";
  constructor(
    message: string,
    readonly code: "files_off" | "storage_down",
  ) {
    super(message);
  }
}

/** A call made more often than its limit allows; `retryAfter` is the seconds until one would pass. */
export class RateLimitedError extends ServiceError {
  readonly code = "rate_limited";
  override readonly name = "RateLimitedError";
  constructor(
    message: string,
    readonly retryAfter: number,
  ) {
    super(message);
  }
}
