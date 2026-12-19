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
      return data?.kind === "signup" &&
        data.status === "approved" &&
        !data.expired &&
        Date.parse(data.expiresAt) > Date.now()
        ? 5000
        : false;
    },
  });
  const client = useQueryClient();
  const [pending, setPending] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [remaining, setRemaining] = useState(0);
  useEffect(() => {
    if (error?.status !== 429 || !error.retryAfter) return;
    const until = Date.now() + error.retryAfter * 1000;
    const timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setRemaining(seconds);
      if (!seconds) setError(null);
    }, 1000);
    return () => clearInterval(timer);
  }, [error]);
  const inFlight = useRef(false);
  // Keep the code out of the mutation cache, including after a failed attempt.
  async function decide(body?: BotAccessApproveRequest) {
    if (inFlight.current || (body && remaining)) return;
    inFlight.current = true;
    setPending(body ? "approve" : "deny");
    setError(null);
    setRemaining(0);
    try {
      const answer = await (body
        ? api.approveBotAccess(id, body)
        : api.denyBotAccess(id));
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
      if (cause.code === "invalid_user_code" || cause.status === 409)
        await client.refetchQueries({ queryKey, type: "active" });
      setError(cause);
      if (cause.status === 429) setRemaining(cause.retryAfter ?? 0);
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
    return <ListSkeleton className="mx-auto max-w-268 px-4" />;
  }
  return (
    <BotAccessView
      request={query.data}
      ownerName={ownerName}
      pending={pending}
      error={
        error && {
          code: error.code,
          message: error.message,
          retryAfter: remaining || null,
        }
      }
      onClearError={() => {
        if (!remaining) setError(null);
      }}
      onApprove={(body) => void decide(body)}
      onDeny={() => void decide()}
    />
  );
}
