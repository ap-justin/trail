import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { AppPage, useChrome } from "@/app/chrome";
import {
  BotAccessExpired,
  BotAccessForbidden,
  BotAccessView,
} from "@/components/bot-access";
import { ErrorState, ListSkeleton } from "@/components/states";
import { ApiError, api } from "@/lib/api";
import type {
  BotAccessApproveRequest,
  BotAccessOwnerRequestView,
} from "@/lib/api-types";
import { keys } from "@/lib/queries";

export const Route = createFileRoute("/_app/bot-access/$id")({
  component: BotAccessRoute,
});

function BotAccessRoute() {
  const { id } = Route.useParams();
  const {
    session: { ownerName, viewer },
  } = useChrome();
  return (
    <AppPage section={null} heading="Bot access">
      {viewer.isOwner ? (
        <OwnerRequest key={id} id={id} />
      ) : (
        <BotAccessForbidden ownerName={ownerName} handle={viewer.handle} />
      )}
    </AppPage>
  );
}

function OwnerRequest({ id }: { id: string }) {
  const {
    session: { ownerName, viewer },
  } = useChrome();
  const queryKey = keys.botAccess(id);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.botAccess(id, signal),
    gcTime: 0,
    refetchInterval: ({ state: { data, error } }) => {
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500
      )
        return false;
      // A signup waits for its key claim, an invite for the bot to collect its token.
      return data?.kind !== "scope_edit" &&
        data?.status === "approved" &&
        !data.expired &&
        Date.parse(data.expiresAt) > Date.now()
        ? 5000
        : false;
    },
  });
  // The owner's view of a request names its invite; the list has its token
  // prefix, expiry and the key each bot got through it.
  const inviteId = query.data?.approvedScope
    ? query.data.invite?.id
    : undefined;
  const invites = useQuery({
    queryKey: keys.serverInvites,
    queryFn: api.serverInvites,
    enabled: inviteId !== undefined,
  });
  const invite = invites.data?.invites.find((i) => i.id === inviteId);
  const client = useQueryClient();
  // A claim while this page is open adds a bot, or mints the invite.
  const status = query.data?.status;
  const lastStatus = useRef(status);
  useEffect(() => {
    if (lastStatus.current === "approved" && status === "claimed")
      void client.invalidateQueries({ queryKey: keys.serverInvites });
    lastStatus.current = status;
  }, [status, client]);
  const [pending, setPending] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [retryUntil, setRetryUntil] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [needsStatus, setNeedsStatus] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!retryUntil) return;
    const timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((retryUntil - Date.now()) / 1000));
      setRemaining(seconds);
      if (!seconds) {
        setRetryUntil(0);
        setError((current) => (current?.status === 429 ? null : current));
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [retryUntil]);
  const inFlight = useRef(false);
  // Keep the code out of the mutation cache, including after a failed attempt.
  async function decide(body?: BotAccessApproveRequest) {
    if (inFlight.current || needsStatus || (body && remaining)) return;
    inFlight.current = true;
    setPending(body ? "approve" : "deny");
    setError(null);
    try {
      const answer = await (body
        ? api.approveBotAccess(id, body)
        : api.denyBotAccess(id));
      if (!mounted.current) {
        void client.invalidateQueries({ queryKey });
        return;
      }
      await client.cancelQueries({ queryKey });
      client.setQueryData<BotAccessOwnerRequestView>(
        queryKey,
        (current) => current && answer,
      );
    } catch (cause) {
      if (!(cause instanceof ApiError)) throw cause;
      if (cause.status === 401 || cause.status === 403)
        void client.invalidateQueries({ queryKey: keys.me });
      // The fifth wrong code denies the request. A conflict may mean someone already decided.
      if (cause.code === "invalid_user_code" || cause.status === 409) {
        if (!mounted.current) {
          void client.invalidateQueries({ queryKey });
          return;
        }
        const result = await query.refetch();
        setNeedsStatus(!result.isSuccess);
      }
      setError(cause);
      if (cause.status === 429 && cause.retryAfter) {
        setRemaining(cause.retryAfter);
        setRetryUntil(Date.now() + 1000 * cause.retryAfter);
      }
    } finally {
      setPending(null);
      inFlight.current = false;
    }
  }
  for (const failure of [query.error, error]) {
    if (!(failure instanceof ApiError)) continue;
    if (failure.status === 403)
      return (
        <BotAccessForbidden ownerName={ownerName} handle={viewer.handle} />
      );
    if (failure.status === 404 || failure.status === 410)
      return <BotAccessExpired />;
  }
  if (!query.data) {
    if (query.isError)
      return (
        <ErrorState
          title="Couldn't load access request"
          description="Check your connection, then try again."
          onRetry={() => void query.refetch()}
        />
      );
    return <ListSkeleton className="px-4 lg:pt-7 lg:pr-6 lg:pl-8" />;
  }
  const blocked = needsStatus && query.data.status === "pending";
  return (
    <>
      {blocked && (
        <ErrorState
          title="Couldn't confirm the request status"
          description="Check your connection before trying again."
          onRetry={async () => {
            const result = await query.refetch();
            if (result.isSuccess) setNeedsStatus(false);
          }}
        />
      )}
      <div hidden={blocked}>
        <BotAccessView
          request={query.data}
          invite={invite}
          inviteStatus={inviteId === undefined ? undefined : invites.status}
          onRetryInvite={() => void invites.refetch()}
          ownerName={ownerName}
          pending={pending}
          error={
            !blocked && (error || remaining)
              ? {
                  code: error?.code ?? "rate_limited",
                  message:
                    error?.status === 429 && remaining
                      ? ""
                      : (error?.message ?? ""),
                  retryAfter: remaining || null,
                }
              : null
          }
          onClearError={() => {
            if (!remaining) setError(null);
          }}
          onApprove={(body) => void decide(body)}
          onDeny={() => void decide()}
        />
      </div>
    </>
  );
}
