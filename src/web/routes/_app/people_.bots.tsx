import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { AppPage, useChrome } from "@/app/chrome";
import { NotFoundPage } from "@/app/not-found-page";
import { BotsView } from "@/components/bots";
import { PeopleTabs } from "@/components/people-tabs";
import { api } from "@/lib/api";
import { type BotSearch, validateBotSearch } from "@/lib/bot-search";
import { statusOf } from "@/lib/loadable";
import { botsQuery, keys } from "@/lib/queries";

// `people_`: a page of its own beside People, not inside its layout
export const Route = createFileRoute("/_app/people_/bots")({
  validateSearch: validateBotSearch,
  component: BotsRoute,
});

// the server refuses anyone else; this page never asks on their behalf
function BotsRoute() {
  const { session } = useChrome();
  return session.viewer.isOwner ? <BotsPage /> : <NotFoundPage />;
}

function BotsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const bots = useQuery(botsQuery);
  // the other tabs' counts
  const people = useQuery({ queryKey: keys.people, queryFn: api.people });
  const invites = useQuery({
    queryKey: keys.serverInvites,
    queryFn: api.serverInvites,
  });
  // the text typed, until the URL that follows it has caught up
  const [typed, setTyped] = useState<string | null>(null);

  const setSearch = (change: BotSearch) =>
    navigate({
      search: (current) => ({ ...current, ...change }),
      replace: true,
      resetScroll: false,
    });
  const setQuery = async (q: string, change?: BotSearch) => {
    setTyped(q);
    await setSearch({ q: q || undefined, ...change });
    setTyped((current) => (current === q ? null : current));
  };

  return (
    <AppPage section="people" heading="People">
      <BotsView
        tabs={
          <PeopleTabs
            current="bots"
            counts={{
              people: people.data?.items.length,
              bots: bots.data?.items.length,
              invites: invites.data?.invites.length,
            }}
          />
        }
        status={statusOf(bots)}
        bots={bots.data?.items ?? []}
        query={typed ?? search.q ?? ""}
        access={search.access ?? null}
        onQueryChange={(q) => void setQuery(q)}
        onAccessChange={(access) =>
          void setSearch({ access: access ?? undefined })
        }
        onClear={() => void setQuery("", { access: undefined })}
        onRetry={() => void bots.refetch()}
      />
    </AppPage>
  );
}
