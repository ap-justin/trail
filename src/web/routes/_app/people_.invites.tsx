import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AppPage, useChrome } from "@/app/chrome";
import { NotFoundPage } from "@/app/not-found-page";
import { PeopleTabs } from "@/components/people-tabs";
import { ServerInvitesView } from "@/components/server-invites";
import { api } from "@/lib/api";
import type { ServerInviteView } from "@/lib/api-types";
import { statusOf } from "@/lib/loadable";
import { botsQuery, keys } from "@/lib/queries";

// `people_`: a page of its own beside People, not inside its layout
export const Route = createFileRoute("/_app/people_/invites")({
  component: ServerInvitesRoute,
});

// the page is the owner's alone; the server answers anyone else 403, and this page never asks on their behalf
function ServerInvitesRoute() {
  const { session } = useChrome();
  return session.viewer.isOwner ? <ServerInvitesPage /> : <NotFoundPage />;
}

type List = { invites: ServerInviteView[] };

function ServerInvitesPage() {
  const queryClient = useQueryClient();
  const invites = useQuery({
    queryKey: keys.serverInvites,
    queryFn: api.serverInvites,
  });
  // the other tabs' counts
  const people = useQuery({ queryKey: keys.people, queryFn: api.people });
  const bots = useQuery(botsQuery);

  const edit = (
    id: string,
    change: (invite: ServerInviteView) => ServerInviteView,
  ) =>
    queryClient.setQueryData<List>(
      keys.serverInvites,
      (current) =>
        current && {
          invites: current.invites.map((i) => (i.id === id ? change(i) : i)),
        },
    );
  // each write answers with the invite as it now stands
  const put = (invite: ServerInviteView) => edit(invite.id, () => invite);
  const setKeyRevoked = (id: string, keyPrefix: string, at: string | null) =>
    edit(id, (invite) => ({
      ...invite,
      bots: invite.bots.map((bot) =>
        bot.keyPrefix === keyPrefix ? { ...bot, revokedAt: at } : bot,
      ),
    }));

  return (
    <AppPage section="people" heading="People">
      <ServerInvitesView
        tabs={
          <PeopleTabs
            current="invites"
            counts={{
              people: people.data?.items.length,
              bots: bots.data?.items.length,
              invites: invites.data?.invites.length,
            }}
          />
        }
        status={statusOf(invites)}
        invites={invites.data?.invites ?? []}
        onRetry={() => void invites.refetch()}
        onUpdate={async (id, update) =>
          put(await api.updateServerInvite(id, update))
        }
        onRevoke={async (id) => put(await api.revokeServerInvite(id))}
        onRevokeKeys={async (id, alsoInvite) => {
          put((await api.revokeServerInviteKeys(id)).invite);
          if (alsoInvite) put(await api.revokeServerInvite(id));
        }}
        onRevokeKey={async (id, keyPrefix) => {
          // the row shows the key revoked at once, and takes it back if trail refuses
          await queryClient.cancelQueries({ queryKey: keys.serverInvites });
          setKeyRevoked(id, keyPrefix, new Date().toISOString());
          try {
            put(await api.revokeServerInviteKey(id, keyPrefix));
          } catch (cause) {
            setKeyRevoked(id, keyPrefix, null);
            throw cause;
          }
        }}
      />
    </AppPage>
  );
}
