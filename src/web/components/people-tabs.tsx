import { AppLink, textLinkFocus } from "@/components/app-link";
import { paths } from "@/lib/paths";
import { cn } from "@/lib/utils";

const tabs = [
  { id: "people", label: "People", href: paths.people },
  { id: "bots", label: "Bots", href: paths.bots },
  { id: "invites", label: "Server invites", href: paths.serverInvites },
] as const;

/**
 * The owner's People pages as line tabs: each is its own route, so a tab is a link
 * marked current. A count shows once loaded and above zero.
 */
export function PeopleTabs({
  current,
  counts,
}: {
  current: (typeof tabs)[number]["id"];
  counts: Partial<Record<(typeof tabs)[number]["id"], number>>;
}) {
  return (
    <nav aria-label="People pages" className="border-b border-rule max-lg:px-4">
      <ul className="flex gap-5">
        {tabs.map((tab) => {
          const active = tab.id === current;
          const count = counts[tab.id];
          return (
            <li key={tab.id}>
              <AppLink
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  textLinkFocus,
                  // every tab is medium weight, so the label doesn't shift when it becomes current
                  "-mb-px flex h-11 items-center gap-1.5 rounded-none border-b-2 font-medium lg:h-8",
                  active
                    ? "border-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {tab.label}
                {/* the space sits outside the span so the link's name reads "Server invites 2" */}
                {count ? (
                  <>
                    {" "}
                    <span className="font-normal text-muted-foreground">
                      {count}
                    </span>
                  </>
                ) : null}
              </AppLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
