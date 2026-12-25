import type {
  BotAccessApproveRequest,
  BotAccessOwnerRequestView,
  CommentFileView,
  FeedView,
  MeView,
  PeopleView,
  PersonView,
  SearchView,
  ServerInviteView,
  WebAnswerCreate,
  WebBotListView,
  WebBotPageView,
  WebItemListView,
  WebItemRowView,
  WebItemType,
  WebItemView,
  WebPostedCommentView,
  WebProductDetailView,
  WebProductListView,
  WebProjectDetailView,
  WebProjectItemsView,
  WebProjectPageView,
  WebSinceLastVisitView,
  WebStatusUpdatePageView,
  WebTagBotsView,
  WebTagItemsView,
  WebWaitingOnYouView,
  WebWorkingNowView,
} from "@/lib/api-types";

/** A non-2xx answer from trail, carrying the server's own message; or no answer at all (status 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Seconds the server's Retry-After asks to wait; null without one. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const offline = () =>
  new ApiError(
    0,
    "network",
    "Couldn't reach trail. Check your connection, then try again.",
  );

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: init?.body
        ? { "content-type": "application/json", ...init.headers }
        : init?.headers,
    });
  } catch {
    throw offline();
  }
  if (response.status === 204) return undefined as T;
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw refusal(response.status, body, response.headers.get("retry-after"));
  }
  // cut off after its status: as good as no answer, so a write is never taken for done
  if (body === null) throw offline();
  return body as T;
}

function refusal(status: number, body: unknown, wait: string | null): ApiError {
  const error = (body as { error?: { code?: string; message?: string } })
    ?.error;
  const retryAfter = Number(wait ?? "");
  return new ApiError(
    status,
    error?.code ?? "http_error",
    error?.message ?? `trail answered ${status}.`,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
  );
}

type SentShare = (sent: number) => void;

/**
 * Posts a file's bytes as they are, telling `onProgress` the share sent, 0 to 1.
 * XMLHttpRequest, as fetch reports no progress of what it sends.
 */
function upload<T>(
  path: string,
  file: File,
  { signal, onProgress }: { signal: AbortSignal; onProgress: SentShare },
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    // the server reads the type from the bytes, whatever the browser takes the file for
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.responseType = "json";
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    xhr.upload.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable) onProgress(loaded / total);
    };
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    xhr.onabort = () => reject(signal.reason);
    xhr.onerror = () => reject(offline());
    xhr.onload = () => {
      if (xhr.status === 201 && xhr.response) resolve(xhr.response as T);
      else
        reject(
          refusal(
            xhr.status,
            xhr.response,
            xhr.getResponseHeader("retry-after"),
          ),
        );
    };
    xhr.send(file);
  });
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});

const query = (params: Record<string, string | number | null | undefined>) => {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) search.set(name, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
};

const web = (path: string) => `/api/web${path}`;
const seg = encodeURIComponent;
const accessRequest = (id: string) => web(`/bot-access/requests/${seg(id)}`);
const serverInvite = (id: string) => web(`/bot-access/invites/${seg(id)}`);

export type FeedFilter = {
  actor: string | null;
  product: string | null;
  /** A project slug. */
  project: string | null;
  type: WebItemType | null;
};

/** A product's or project's item list filters; null is All. */
export type ItemQuery = {
  type: WebItemType | null;
  /** `open` matches triage too. */
  status: Exclude<WebItemRowView["status"], "triage"> | null;
  /** A person's name, trimmed: the items waiting on them, matched ignoring the case of A-Z. */
  waitingOn: string | null;
};

export type ProjectItemQuery = ItemQuery & {
  /** One of the project's product keys. */
  product: string | null;
};

/** The server's page-size ceiling (`pageQuerySchema` in src/shared/schemas.ts). */
export const MAX_PAGE = 200;

export const api = {
  me: () => request<MeView>(web("/me")),
  products: () => request<WebProductListView>(web("/products")),
  product: (key: string) =>
    request<WebProductDetailView>(web(`/products/${seg(key)}`)),
  productItems: (
    key: string,
    filters: ItemQuery,
    cursor: string | null,
    signal?: AbortSignal,
  ) =>
    request<WebItemListView>(
      web(
        `/products/${seg(key)}/items${query({ ...filters, cursor, limit: MAX_PAGE })}`,
      ),
      { signal },
    ),
  productStatusUpdates: (key: string) =>
    request<WebStatusUpdatePageView>(
      web(`/products/${seg(key)}/status-updates${query({ limit: MAX_PAGE })}`),
    ),
  projects: (cursor: string | null, signal?: AbortSignal) =>
    request<WebProjectPageView>(
      web(`/projects${query({ cursor, limit: MAX_PAGE })}`),
      { signal },
    ),
  project: (slug: string) =>
    request<WebProjectDetailView>(web(`/projects/${seg(slug)}`)),
  projectItems: (
    slug: string,
    filters: ProjectItemQuery,
    cursor: string | null,
    signal?: AbortSignal,
  ) =>
    request<WebProjectItemsView>(
      web(
        `/projects/${seg(slug)}/items${query({ ...filters, cursor, limit: MAX_PAGE })}`,
      ),
      { signal },
    ),
  projectStatusUpdates: (slug: string) =>
    request<WebStatusUpdatePageView>(
      web(`/projects/${seg(slug)}/status-updates${query({ limit: MAX_PAGE })}`),
    ),
  issue: (key: string) => request<WebItemView>(web(`/items/${seg(key)}`)),
  feed: (filter: FeedFilter) =>
    request<FeedView>(web(`/feed${query({ ...filter, limit: MAX_PAGE })}`)),
  workingNow: () => request<WebWorkingNowView>(web("/working-now")),
  waitingOnYou: () => request<WebWaitingOnYouView>(web("/waiting-on-you")),
  sinceLastVisit: () =>
    request<WebSinceLastVisitView>(web("/since-last-visit")),
  /** `seq` is the one of the view on screen. */
  markSeen: (seq: number) =>
    request<WebSinceLastVisitView>(
      web("/since-last-visit"),
      json("POST", { seq }),
    ),
  search: (q: string) => request<SearchView>(web(`/search${query({ q })}`)),
  createIssue: (issue: {
    product: string;
    title: string;
    description: string;
  }) => request<WebItemView>(web("/issues"), json("POST", issue)),
  /**
   * Text, uploaded files, or both. trail answers a second post with the same
   * `idempotencyKey` with the first one's comment, so a retry never posts twice.
   */
  comment: (
    issueKey: string,
    { body, fileIds }: { body: string; fileIds: string[] },
    idempotencyKey: string,
  ) =>
    request<WebPostedCommentView>(web(`/items/${seg(issueKey)}/comments`), {
      ...json("POST", {
        ...(body !== "" && { body }),
        ...(fileIds.length > 0 && { fileIds }),
      }),
      headers: { "idempotency-key": idempotencyKey },
    }),
  /** One file's bytes, for a comment on the item to name by the id this answers. */
  uploadFile: (
    issueKey: string,
    file: File,
    options: { signal: AbortSignal; onProgress: SentShare },
  ) =>
    upload<CommentFileView>(
      web(
        `/items/${seg(issueKey)}/files${query({ name: file.name || "file" })}`,
      ),
      file,
      options,
    ),
  answer: (issueKey: string, answer: WebAnswerCreate) =>
    request<WebPostedCommentView>(
      web(`/items/${seg(issueKey)}/answer`),
      json("POST", answer),
    ),
  /** The bots a comment on the item can tag, and the product keys an item's key can start with. */
  tagBots: (issueKey: string) =>
    request<WebTagBotsView>(web(`/items/${seg(issueKey)}/tags/bots`)),
  /** The items `q`, what was typed after the @, finds. */
  tagItems: (issueKey: string, q: string) =>
    request<WebTagItemsView>(
      web(`/items/${seg(issueKey)}/tags/items${query({ q })}`),
    ),
  botAccess: (id: string, signal: AbortSignal) =>
    request<BotAccessOwnerRequestView>(accessRequest(id), { signal }),
  approveBotAccess: (id: string, body: BotAccessApproveRequest) =>
    request<BotAccessOwnerRequestView>(
      `${accessRequest(id)}/approve`,
      json("POST", body),
    ),
  denyBotAccess: (id: string) =>
    request<BotAccessOwnerRequestView>(
      `${accessRequest(id)}/deny`,
      json("POST", {}),
    ),
  serverInvites: () =>
    request<{ invites: ServerInviteView[] }>(web("/bot-access/invites")),
  /** `expiresAt`: an ISO time with offset; `maxBots`: null for no limit. */
  updateServerInvite: (
    id: string,
    body: { expiresAt?: string; maxBots?: number | null },
  ) => request<ServerInviteView>(serverInvite(id), json("PATCH", body)),
  revokeServerInvite: (id: string) =>
    request<ServerInviteView>(`${serverInvite(id)}/revoke`, { method: "POST" }),
  revokeServerInviteKeys: (id: string) =>
    request<{ revoked: number; invite: ServerInviteView }>(
      `${serverInvite(id)}/revoke-keys`,
      { method: "POST" },
    ),
  revokeServerInviteKey: (id: string, keyPrefix: string) =>
    request<ServerInviteView>(
      `${serverInvite(id)}/keys/${seg(keyPrefix)}/revoke`,
      { method: "POST" },
    ),
  people: () => request<PeopleView>(web("/people")),
  invite: (invite: { username: string; products: string[] }) =>
    request<PersonView>(web("/people"), json("POST", invite)),
  setProjects: (username: string, products: string[]) =>
    request<PersonView>(
      web(`/people/${seg(username)}`),
      json("PUT", { products }),
    ),
  remove: (username: string) =>
    request<void>(web(`/people/${seg(username)}`), { method: "DELETE" }),
  bots: () => request<WebBotListView>(web("/bots")),
  bot: (id: string) => request<WebBotPageView>(web(`/bots/${seg(id)}`)),
  /**
   * better-auth answers with the GitHub URL to send the browser to. GitHub returns to
   * `callbackURL`, or on a failure to `/sign-in?error=<code>`.
   */
  signIn: (callbackURL: string) =>
    request<{ url: string }>(
      "/api/auth/sign-in/social",
      json("POST", {
        provider: "github",
        callbackURL,
        errorCallbackURL: "/sign-in",
      }),
    ),
  /**
   * Asks for a sign-in link at `email`. The answer is the same whether or not the address
   * is invited. The link opens /sign-in/confirm, which signs in and goes on to `callbackURL`.
   */
  emailLink: (email: string, callbackURL: string) =>
    request<{ status: boolean }>(
      "/api/auth/sign-in/magic-link",
      json("POST", { email, callbackURL }),
    ),
  /** Spends a sign-in link's token: sets the session cookie and answers where to go. */
  confirmLink: (token: string, callbackURL: string) =>
    request<{ redirectTo: string }>(
      "/api/auth/magic-link/confirm",
      json("POST", { token, callbackURL }),
    ),
  /** Preview mode only: signs in as the seeded owner; sets the session cookie. */
  previewSignIn: () =>
    request<{ redirectTo: string }>("/api/preview/sign-in", json("POST", {})),
  signOut: () => request<unknown>("/api/auth/sign-out", json("POST", {})),
  eventsUrl: (filter: FeedFilter) => web(`/events${query(filter)}`),
  /** Only `actor`, `access` and `workflow` events and heartbeats: no feed entries, no replay, its own per-person cap. */
  actorEventsUrl: () => web(`/events${query({ only: "actors" })}`),
};

/** trail answers a missing and a hidden project or issue alike, with 404. */
export const isNotFound = (error: Error | null) =>
  error instanceof ApiError && error.status === 404;
