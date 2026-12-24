import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate, redirect } from "@tanstack/react-router";
import { AppPage } from "@/app/chrome";
import { NotFoundPage } from "@/app/not-found-page";
import { RowsMissing } from "@/app/rows-missing";
import type { NotesRead } from "@/components/notes";
import {
  ProjectHeading,
  type ProjectItemFilters,
  ProjectView,
} from "@/components/project";
import {
  type UnfinishedState,
  unfinishedStates,
} from "@/components/workflow-state";
import { api, isNotFound } from "@/lib/api";
import type { WebProjectItemsView } from "@/lib/api-types";
import {
  type ItemSearch,
  itemSearchOf,
  searchText,
  validateItemSearch,
} from "@/lib/item-search";
import { loadableAfter, loadableOf } from "@/lib/loadable";
import {
  keys,
  productQuery,
  projectItemsQuery,
  projectNoteCountsQuery,
} from "@/lib/queries";

// slugs are lowercase, so a segment with a capital and no lowercase is a product key
// from before projects: /projects/TRL was the TRL product's page
const productKey = /^(?=.*[A-Z])[A-Z0-9]{2,10}$/;

/** `?view=list` and its item filters, or the Workflow's `?state=`; `?product=` filters both. */
type ProjectSearch = ItemSearch & {
  view?: "list";
  state?: UnfinishedState;
  product?: string;
};

// module-scoped so the query reruns the flatten only when the list changes, not every render;
// structural sharing keeps the notes' identity either way
const notesOfGroups = (list: WebProjectItemsView): NotesRead => ({
  items: list.groups.flatMap((group) => group.items),
  nextCursor: list.nextCursor,
  total: list.counts.notes.current,
});

const waitingOnOf = (list: WebProjectItemsView) => list.waitingOn;

export const Route = createFileRoute("/_app/projects/$slug")({
  validateSearch: (search: Record<string, unknown>): ProjectSearch => {
    const items = validateItemSearch(search);
    // an item filter is the list's, so a link that carries one opens the list
    const list =
      search.view === "list" ||
      Object.values(items).some((filter) => filter !== undefined);
    return {
      ...items,
      view: list ? "list" : undefined,
      state: list
        ? undefined
        : unfinishedStates.find((state) => state === search.state),
      // product keys are uppercase; the server reads ?product= in any case
      product: searchText(search.product)?.toUpperCase(),
    };
  },
  beforeLoad: ({ params, search }) => {
    if (productKey.test(params.slug)) {
      throw redirect({
        to: "/products/$key",
        params: { key: params.slug },
        search: { status: search.status, type: search.type },
        replace: true,
      });
    }
  },
  component: ProjectPage,
});

function ProjectPage() {
  const { slug } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const project = useQuery({
    queryKey: keys.project(slug),
    queryFn: () => api.project(slug),
  });
  // an old product link, /projects/trl, or a ?product= that matches none of the project's
  // products: either may be a key a product had
  const asked = isNotFound(project.error)
    ? slug.toUpperCase()
    : project.data?.products.every((p) => p.key !== search.product)
      ? search.product
      : undefined;
  const named = useQuery({
    ...productQuery(asked ?? ""),
    enabled: asked !== undefined && productKey.test(asked),
  });
  // a product the project doesn't draw from (or the viewer can't see) is All, not a 404
  const product =
    search.product !== undefined &&
    project.data?.products.some((p) => p.key === search.product)
      ? search.product
      : null;
  const filters: ProjectItemFilters = {
    product,
    type: search.type ?? null,
    status: search.status ?? null,
  };
  const waitingOn = search.waitingOn ?? null;
  const view = search.view ?? "workflow";
  // with ?product=, only the project's own products say whether it applies
  const itemsWaitOnProject = search.product !== undefined;
  const productSettled =
    !itemsWaitOnProject || (project.data !== undefined && !named.isLoading);
  // the items and notes are the list's alone
  const listReads = view === "list" && productSettled;
  const items = useQuery({
    ...projectItemsQuery(slug, { ...filters, waitingOn }),
    enabled: listReads,
  });
  // the items' placeholder stays within one product, so across a product change this observer
  // lends the last product's names, keeping the Waiting on select in place until the new list
  // names its own; a failed read ends the placeholder, so the stale names go with it
  const waitingOnOptions = useQuery({
    ...projectItemsQuery(slug, { ...filters, waitingOn }),
    enabled: listReads,
    select: waitingOnOf,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === slug ? previous : undefined,
  }).data;
  // the placeholder lends only its counts: its groups' counts follow the last tab's filters
  const counts = items.data?.counts ?? null;
  const shownItems = items.isPlaceholderData
    ? { data: undefined, isError: false }
    : items;
  // from the first page of whichever list under this product filter read last, so a long
  // list's later pages don't hold up the Notes section, and a tab whose read failed keeps them;
  // while a product filter's first list loads, the last filter's keep the section in place,
  // but a failed read leaves nothing coming to replace them
  const noteCountsQuery = useQuery({
    ...projectNoteCountsQuery(slug, product),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === slug ? previous : undefined,
  });
  const noteCounts =
    !productSettled || (noteCountsQuery.isPlaceholderData && items.isError)
      ? null
      : (noteCountsQuery.data ?? null);
  // the Notes section's, under the product filter the counts it reads follow, once they say
  // there are current notes; a list of notes has no section, and the last filter's counts
  // don't say this one has any
  const notes = useQuery({
    ...projectItemsQuery(slug, {
      product,
      type: "note",
      status: "current",
      waitingOn: null,
    }),
    enabled:
      listReads &&
      filters.type !== "note" &&
      waitingOn === null &&
      !noteCountsQuery.isPlaceholderData &&
      (noteCounts?.current ?? 0) > 0,
    select: notesOfGroups,
  });
  const updates = useQuery({
    queryKey: keys.projectStatusUpdates(slug),
    queryFn: () => api.projectStatusUpdates(slug),
  });

  if (isNotFound(project.error)) {
    if (named.isLoading) return null;
    return named.data ? (
      <Navigate
        to="/products/$key"
        params={{ key: named.data.key }}
        search={{ status: search.status, type: search.type }}
        replace
      />
    ) : (
      <NotFoundPage />
    );
  }
  if (named.data && named.data.key !== asked) {
    return (
      <Navigate
        to="/projects/$slug"
        params={{ slug }}
        search={{ ...search, product: named.data.key }}
        replace
      />
    );
  }
  return (
    <AppPage
      section="projects"
      heading={<ProjectHeading project={project.data ?? { name: "" }} />}
    >
      <ProjectView
        project={loadableOf(project)}
        view={view}
        onViewChange={(next) =>
          void navigate({
            search: {
              view: next === "list" ? next : undefined,
              product: product ?? undefined,
            },
          })
        }
        stepState={search.state ?? null}
        onStepFiltersChange={(next) =>
          void navigate({
            search: {
              state: next.state ?? undefined,
              product: next.product ?? undefined,
            },
          })
        }
        items={
          itemsWaitOnProject
            ? loadableAfter(shownItems, project)
            : loadableOf(shownItems)
        }
        counts={counts}
        notes={loadableOf(notes)}
        noteCounts={noteCounts}
        statusUpdates={loadableOf(updates)}
        filters={filters}
        onFiltersChange={(next) =>
          void navigate({
            search: {
              view: "list",
              ...itemSearchOf(next),
              ...(next.product && { product: next.product }),
              waitingOn: waitingOn ?? undefined,
            },
          })
        }
        waitingOn={waitingOn}
        waitingOnOptions={waitingOnOptions ?? null}
        onWaitingOnChange={(name) =>
          void navigate({
            search: (prev) => ({ ...prev, waitingOn: name ?? undefined }),
          })
        }
        onRetryProject={() => void project.refetch()}
        // a refetch ignores `enabled`, so items still waiting on the project wait on its retry
        onRetryItems={() =>
          void (productSettled ? items.refetch() : project.refetch())
        }
        onRetryNotes={() => void notes.refetch()}
        onRetryStatusUpdates={() => void updates.refetch()}
        footer={
          view === "list" && (
            <RowsMissing
              list={shownItems.data}
              shown={
                shownItems.data?.groups.reduce(
                  (n, g) => n + g.items.length,
                  0,
                ) ?? 0
              }
              notes={
                filters.type === "note"
                  ? {
                      status: filters.status,
                      // A to Z by product, newest first within one
                      order: product === null ? "first" : "newest",
                    }
                  : undefined
              }
            />
          )
        }
      />
    </AppPage>
  );
}
