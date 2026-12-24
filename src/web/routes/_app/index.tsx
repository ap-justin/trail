import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate, useRouter } from "@tanstack/react-router";
import { AppPage, useChrome } from "@/app/chrome";
import { FeedView, LiveIndicator } from "@/components/feed";
import type { FeedFilter } from "@/lib/api";
import { type FeedSearch, validateFeedSearch } from "@/lib/item-search";
import { productQuery, workingNowQuery } from "@/lib/queries";
import { useAnswerAsk } from "@/lib/use-answer-ask";
import { useLiveFeed } from "@/lib/use-live-feed";
import { useSinceLastVisit } from "@/lib/use-since-last-visit";
import { useWaitingOnYou } from "@/lib/use-waiting-on-you";

export const Route = createFileRoute("/_app/")({
  validateSearch: validateFeedSearch,
  component: FeedPage,
});

function FeedPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const filter: FeedFilter = {
    actor: search.actor ?? null,
    product: search.product ?? null,
    project: search.project ?? null,
    type: search.type ?? null,
  };
  // replace: a filter is a view of this page, so Back leaves the feed rather than stepping through them
  const setSearch = (change: (prev: FeedSearch) => FeedSearch) =>
    void navigate({ search: change, replace: true });
  const router = useRouter();
  const { session } = useChrome();
  const feed = useLiveFeed(filter, {
    onFilterGone: (gone) => {
      // a check that answers once the viewer has moved on would replace their new page with the feed
      if (router.latestLocation.pathname !== Route.fullPath) return;
      setSearch((prev) => ({
        ...prev,
        actor: prev.actor === gone.actor ? undefined : prev.actor,
        product: prev.product === gone.product ? undefined : prev.product,
        project: prev.project === gone.project ? undefined : prev.project,
      }));
    },
  });
  // a filter the feed answers without offering it is a key its product had before a rename
  const renamed = useQuery({
    ...productQuery(filter.product ?? ""),
    enabled:
      filter.product !== null &&
      feed.status === "ready" &&
      !feed.filters.products.some((p) => p.key === filter.product),
  }).data;
  // no strip until the first read answers, nor if it fails; a later failed re-read keeps the
  // last good one, except after an access event, which drops it (`useLiveFeed`)
  const workingNow = useQuery(workingNowQuery).data;
  const waitingOnYou = useWaitingOnYou();
  const sinceLastVisit = useSinceLastVisit();
  const answers = useAnswerAsk();
  const noProducts = !session.viewer.isOwner && session.products.length === 0;
  if (renamed && renamed.key !== filter.product) {
    return (
      <Navigate to="/" search={{ ...search, product: renamed.key }} replace />
    );
  }
  return (
    <AppPage
      section="feed"
      heading="Feed"
      // nothing until the stream first opens: neither Live nor Reconnecting is true yet;
      // nor while a member with no products has no rows, which hides the filters too;
      // the stream checks access per event, so a product granted mid-view starts delivering
      headingAccessory={
        feed.connection === "open" &&
        !(noProducts && feed.entries.length === 0) && (
          <LiveIndicator connection="open" />
        )
      }
    >
      <FeedView
        status={feed.status}
        entries={feed.entries}
        freshIds={feed.freshIds}
        connection={
          feed.connection === "reconnecting" ? "reconnecting" : "open"
        }
        pendingCount={feed.pendingCount}
        onShowPending={feed.showPending}
        onAtTopChange={feed.setAtTop}
        filters={feed.filters}
        actorFilter={filter.actor}
        productFilter={filter.product}
        projectFilter={filter.project}
        typeFilter={filter.type}
        onActorFilterChange={(actor) =>
          setSearch((prev) => ({ ...prev, actor: actor ?? undefined }))
        }
        onProductFilterChange={(product) =>
          setSearch((prev) => ({ ...prev, product: product ?? undefined }))
        }
        onProjectFilterChange={(project) =>
          setSearch((prev) => ({ ...prev, project: project ?? undefined }))
        }
        onTypeFilterChange={(type) =>
          setSearch((prev) => ({ ...prev, type: type ?? undefined }))
        }
        onRetry={feed.retry}
        noProducts={noProducts}
        workingNow={workingNow}
        waitingOnYou={waitingOnYou}
        sinceLastVisit={sinceLastVisit}
        answers={answers}
      />
    </AppPage>
  );
}
