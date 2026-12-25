import { useSuspenseQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  Navigate,
  Outlet,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { AppChrome, sessionOf } from "@/app/chrome";
import { TagSourceProvider } from "@/components/tag-source";
import { isMember, meQuery } from "@/lib/queries";
import { useApiTagSource } from "@/lib/use-api-tag-source";

/** Every page behind sign-in. */
export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!isMember(me)) {
      throw redirect({ to: "/sign-in", search: { redirect: location.href } });
    }
  },
  component: AppLayout,
});

function AppLayout() {
  const { data: me } = useSuspenseQuery(meQuery);
  const session = sessionOf(me);
  const tagSource = useApiTagSource();
  // the page on screen: the pending location turns into /sign-in itself once Navigate runs
  const here = useRouterState({ select: (s) => s.resolvedLocation?.href });
  // beforeLoad guards the way in; this follows a /me refetch that ends the session mid-visit
  if (!session) return <Navigate to="/sign-in" search={{ redirect: here }} />;
  return (
    <AppChrome session={session}>
      <TagSourceProvider source={tagSource}>
        <Outlet />
      </TagSourceProvider>
    </AppChrome>
  );
}
