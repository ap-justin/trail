import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate, redirect } from "@tanstack/react-router";
import { AppPage, useChrome } from "@/app/chrome";
import { NotFoundPage } from "@/app/not-found-page";
import { RowsMissing } from "@/app/rows-missing";
import { matchesFilters } from "@/components/item-list";
import type { NotesRead } from "@/components/notes";
import {
  ProductHeading,
  ProductHealth,
  ProductView,
} from "@/components/product";
import { api, isNotFound } from "@/lib/api";
import type { WebItemListView, WebItemRowView } from "@/lib/api-types";
import { itemSearchOf, validateItemSearch } from "@/lib/item-search";
import { loadableOf } from "@/lib/loadable";
import {
  keys,
  productItemsQuery,
  productNoteCountsQuery,
  productQuery,
} from "@/lib/queries";

// module-scoped so the query reruns the select only when the list changes, not every render
const notesOfList = (list: WebItemListView): NotesRead => ({
  items: list.items,
  nextCursor: list.nextCursor,
  total: list.counts.notes.current,
});

// the server matches a name ignoring the case of A-Z alone
const foldAZ = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const isWaitingOn = (item: WebItemRowView, name: string | null) =>
  name === null ||
  (item.waitingOn !== null && foldAZ(item.waitingOn) === foldAZ(name));

export const Route = createFileRoute("/_app/products/$key/")({
  validateSearch: validateItemSearch,
  // product keys are uppercase, and the sidebar and New issue match the URL's key exactly
  beforeLoad: ({ params, search }) => {
    const key = params.key.toUpperCase();
    if (key !== params.key) {
      throw redirect({
        to: "/products/$key",
        params: { key },
        search,
        replace: true,
      });
    }
  },
  component: ProductPage,
});

function ProductPage() {
  const { key } = Route.useParams();
  const search = Route.useSearch();
  const { status = null, type = null, waitingOn = null } = search;
  const filters = { status, type };
  const navigate = Route.useNavigate();
  const { session, openNewIssue } = useChrome();
  const product = useQuery(productQuery(key));
  const items = useQuery(productItemsQuery(key, { ...filters, waitingOn }));
  // the last filter's list stands in only while it has rows under this one: with none, the
  // view would say no matches, and its Show all would clear the filter just picked. The view
  // filters by type and status itself, so the rows waiting on someone else are dropped here
  const standIn = items.isPlaceholderData && {
    ...items.data,
    items: items.data.items.filter((item) => isWaitingOn(item, waitingOn)),
  };
  const shownItems = standIn
    ? standIn.items.some((item) => matchesFilters(item, filters))
      ? { data: standIn, isError: false }
      : { data: undefined, isError: false }
    : items;
  // from the first page of whichever of this product's lists read last, so a long list's
  // later pages don't hold up the Notes section, and a tab whose read failed keeps them
  const noteCounts = useQuery(productNoteCountsQuery(key)).data ?? null;
  // the Notes section's, once the counts say there are current notes; a list of notes has
  // no section
  const notes = useQuery({
    ...productItemsQuery(key, {
      type: "note",
      status: "current",
      waitingOn: null,
    }),
    enabled:
      type !== "note" && waitingOn === null && (noteCounts?.current ?? 0) > 0,
    select: notesOfList,
  });
  const updates = useQuery({
    queryKey: keys.productStatusUpdates(key),
    queryFn: () => api.productStatusUpdates(key),
  });

  if (isNotFound(product.error)) return <NotFoundPage />;
  if (product.data && product.data.key !== key) {
    return (
      <Navigate
        to="/products/$key"
        params={{ key: product.data.key }}
        search={search}
        replace
      />
    );
  }
  // named from the session's list until the product itself has loaded
  const ref = product.data ??
    session.products.find((p) => p.key === key) ?? { key, name: "" };

  return (
    <AppPage
      section="products"
      productKey={key}
      heading={<ProductHeading product={ref} />}
      headingAccessory={
        product.data && <ProductHealth product={product.data} />
      }
    >
      <ProductView
        product={ref}
        detail={product.data ?? null}
        items={loadableOf(shownItems)}
        counts={items.data?.counts ?? null}
        notes={loadableOf(notes)}
        noteCounts={noteCounts}
        statusUpdates={loadableOf(updates)}
        filters={filters}
        onFiltersChange={(next) =>
          void navigate({
            search: {
              ...itemSearchOf(next),
              waitingOn: waitingOn ?? undefined,
            },
          })
        }
        waitingOn={waitingOn}
        waitingOnOptions={items.data?.waitingOn ?? null}
        onWaitingOnChange={(name) =>
          void navigate({
            search: (prev) => ({ ...prev, waitingOn: name ?? undefined }),
          })
        }
        onNewIssue={() => openNewIssue(key)}
        onRetryItems={() => void items.refetch()}
        onRetryNotes={() => void notes.refetch()}
        onRetryStatusUpdates={() => void updates.refetch()}
        footer={
          // the last filter's list stands in until this one loads, and its cap isn't this one's
          <RowsMissing
            list={items.isPlaceholderData ? undefined : items.data}
            shown={items.data?.items.length ?? 0}
            order="newest"
            notes={type === "note" ? { status } : undefined}
          />
        }
      />
    </AppPage>
  );
}
