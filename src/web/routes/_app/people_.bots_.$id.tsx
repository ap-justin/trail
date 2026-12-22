import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AppPage, useChrome } from "@/app/chrome";
import { NotFoundPage } from "@/app/not-found-page";
import { BotBreadcrumb, BotView } from "@/components/bot";
import { isNotFound } from "@/lib/api";
import { statusOf } from "@/lib/loadable";
import { paths } from "@/lib/paths";
import { botQuery } from "@/lib/queries";

// `bots_`: a page of its own beside the Bots tab, not inside its layout
export const Route = createFileRoute("/_app/people_/bots_/$id")({
  component: BotRoute,
});

// the server refuses anyone else; this page never asks on their behalf
function BotRoute() {
  const { session } = useChrome();
  const { id } = Route.useParams();
  return session.viewer.isOwner ? (
    // keyed: another bot's page starts afresh, its long list of bots closed
    <BotPage key={id} id={id} />
  ) : (
    <NotFoundPage />
  );
}

function BotPage({ id }: { id: string }) {
  const bot = useQuery(botQuery(id));
  return (
    <AppPage
      section="people"
      heading={<BotBreadcrumb name={bot.data?.bot.name} />}
      headingKind="breadcrumb"
      back={{ href: paths.bots, label: "Back to Bots" }}
    >
      <BotView
        status={
          isNotFound(bot.error) && !bot.data ? "not_found" : statusOf(bot)
        }
        bot={bot.data}
        onRetry={() => void bot.refetch()}
      />
    </AppPage>
  );
}
