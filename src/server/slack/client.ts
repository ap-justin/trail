const SLACK_API_BASE = "https://slack.com/api";
const REQUEST_TIMEOUT_MS = 10_000;

export type SlackClient = {
  /** Returns the cached token-owner Slack user ID if already resolved, else null. */
  getCachedOwnerUserId(): string | null;
  /** Resolves and caches the Slack user ID owning the configured user token, or null on failure. */
  getOwnerUserId(): Promise<string | null>;
  /** Updates a message in place with `parse: "none"` so mrkdwn links render without mangling. */
  updateMessage(input: {
    channel: string;
    ts: string;
    text: string;
    replyBroadcast?: boolean;
  }): Promise<boolean>;
};

export type SlackClientOptions = {
  userToken: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
};

type SlackApiResponse = {
  ok?: boolean;
  error?: string;
  user_id?: string;
};

/**
 * Minimal Slack Web API client for `auth.test` and `chat.update`.
 * Never logs tokens; failures are logged and return null/false so retries stay safe.
 */
export function createSlackClient({
  userToken,
  fetch: fetchImpl = globalThis.fetch,
  signal,
}: SlackClientOptions): SlackClient {
  let cachedOwnerId: string | null = null;
  let pendingOwner: Promise<string | null> | null = null;

  function requestSignal(): AbortSignal {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async function callSlack(
    method: string,
    body?: Record<string, unknown>,
  ): Promise<SlackApiResponse | null> {
    if (signal?.aborted) return null;
    try {
      const res = await fetchImpl(`${SLACK_API_BASE}/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${userToken}`,
          ...(body
            ? { "content-type": "application/json; charset=utf-8" }
            : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: requestSignal(),
      });
      if (!res.ok) {
        console.warn(`slack ${method} returned HTTP ${res.status}`);
        return null;
      }
      const data = (await res.json()) as SlackApiResponse;
      if (!data.ok) {
        console.warn(
          `slack ${method} failed: ${data.error ?? "unknown_error"}`,
        );
        return null;
      }
      return data;
    } catch (error) {
      if (signal?.aborted) return null;
      console.warn(
        `slack ${method} request failed:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  }

  return {
    getCachedOwnerUserId() {
      return cachedOwnerId;
    },

    async getOwnerUserId() {
      if (cachedOwnerId !== null) return cachedOwnerId;
      if (pendingOwner !== null) return pendingOwner;

      const lookup = (async () => {
        const data = await callSlack("auth.test");
        if (typeof data?.user_id === "string" && data.user_id.length > 0) {
          cachedOwnerId = data.user_id;
          return cachedOwnerId;
        }
        return null;
      })().finally(() => {
        pendingOwner = null;
      });

      pendingOwner = lookup;
      return lookup;
    },

    async updateMessage({ channel, ts, text, replyBroadcast }) {
      const payload: Record<string, unknown> = {
        channel,
        ts,
        text,
        // chat.update defaults to parse="client"; "none" keeps custom <url|label> mrkdwn intact
        parse: "none",
      };
      if (replyBroadcast) payload.reply_broadcast = true;
      const data = await callSlack("chat.update", payload);
      return data !== null;
    },
  };
}
