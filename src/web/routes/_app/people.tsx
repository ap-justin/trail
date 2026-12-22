import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AppPage, useChrome } from "@/app/chrome";
import { NotFoundPage } from "@/app/not-found-page";
import { PeopleView } from "@/components/people";
import { PeopleTabs } from "@/components/people-tabs";
import { ApiError, api } from "@/lib/api";
import { statusOf } from "@/lib/loadable";
import { botsQuery, keys } from "@/lib/queries";
import { useAction, useKeyedAction } from "@/lib/use-action";

// id: the person's {username} path segment, a GitHub username or an email address
type RowWrite =
  | { action: "save"; id: string; productKeys: string[] }
  | { action: "remove"; id: string };

export const Route = createFileRoute("/_app/people")({
  component: PeopleRoute,
});

// the server answers anyone else 404 too; this page never asks on their behalf
function PeopleRoute() {
  const { session } = useChrome();
  return session.viewer.isOwner ? <PeoplePage /> : <NotFoundPage />;
}

function PeoplePage() {
  const { session } = useChrome();
  const queryClient = useQueryClient();
  const people = useQuery({ queryKey: keys.people, queryFn: api.people });
  // the other tabs' counts
  const bots = useQuery(botsQuery);
  const invites = useQuery({
    queryKey: keys.serverInvites,
    queryFn: api.serverInvites,
  });
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: keys.people });

  const invite = useAction(api.invite, refresh);
  const rowWrites = useKeyedAction(
    async (write: RowWrite) => {
      if (write.action === "save")
        await api.setProjects(write.id, write.productKeys);
      else await api.remove(write.id);
    },
    (write) => write.id,
    refresh,
  );

  return (
    <AppPage section="people" heading="People">
      <PeopleView
        tabs={
          <PeopleTabs
            current="people"
            counts={{
              people: people.data?.items.length,
              bots: bots.data?.items.length,
              invites: invites.data?.invites.length,
            }}
          />
        }
        status={statusOf(people)}
        people={people.data?.items ?? []}
        products={session.products}
        onRetry={() => void people.refetch()}
        onInvite={({ username, productKeys }) =>
          invite.run({ username, products: productKeys })
        }
        invitePending={invite.pending}
        inviteError={
          invite.error && {
            message: invite.error.message,
            // 409: already invited, or the owner
            atField:
              invite.error instanceof ApiError && invite.error.status === 409,
          }
        }
        onSaveProducts={(id, productKeys) =>
          rowWrites.run({ action: "save", id, productKeys })
        }
        onRemove={(id) => rowWrites.run({ action: "remove", id })}
        rowMutations={rowWrites.outcomes.map(({ vars, pending, error }) => ({
          id: vars.id,
          action: vars.action,
          pending,
          error: error?.message ?? null,
        }))}
      />
    </AppPage>
  );
}
