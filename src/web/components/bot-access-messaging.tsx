import { Combobox } from "@base-ui/react/combobox";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { ActorAvatar } from "@/components/actor";
import { Marker, Segments } from "@/components/bot-access-scope";
import { KeyPill } from "@/components/text";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type {
  BotAccessOwnerRequestView as RequestView,
  BotAccessScopeView as Scope,
} from "@/lib/api-types";

type Bot = RequestView["availableBots"][number];
type Messaging = Scope["messaging"];
export const modes = { off: "Off", reply_only: "Reply only", send: "Send" };
export const peers = {
  scoped: "Product owners and listed bots",
  all: "All bots",
};

export function BotAvatar({
  name,
  photoUrl,
  large = false,
}: {
  name: string;
  photoUrl: string | null;
  large?: boolean;
}) {
  return (
    <ActorAvatar
      size={large ? "lg" : "xs"}
      actor={{ kind: "bot", name, photoUrl }}
    />
  );
}

function owners(request: RequestView, scope: Scope) {
  const included = new Set(scope.products);
  for (const project of request.availableProjects) {
    if (scope.projects?.includes(project.slug))
      for (const key of project.productKeys) included.add(key);
  }
  const products = request.availableProducts.filter(
    (p) => scope.products === null || included.has(p.key),
  );
  return request.availableBots.flatMap((bot) => {
    if (bot.id === request.bot.id) return [];
    const owned = products.filter((p) => p.ownerId === bot.id);
    return owned.length ? [{ bot, owned }] : [];
  });
}

export function messagingRows(request: RequestView, scope: Scope) {
  const { mode, peers: reach, bots } = scope.messaging;
  const scoped = reach === "scoped";
  return [
    ["Messaging", [modes[mode]]],
    ["Reach", [peers[reach]]],
    [
      "Product owners",
      scoped ? owners(request, scope).map(({ bot }) => bot.name) : [],
    ],
    [
      "Listed bots",
      scoped
        ? bots.filter((name) => !request.bot.id || name !== request.bot.name)
        : [],
    ],
  ] as const;
}

/** The mode, then (muted) who it can message; Off messages nobody. */
export function MessagingSummary({
  request,
  scope,
}: {
  request: RequestView;
  scope: Scope;
}) {
  const { mode, peers, bots } = scope.messaging;
  if (mode === "off") return modes.off;
  const names = new Set([
    ...owners(request, scope).map((o) => o.bot.name),
    ...bots,
  ]);
  if (request.bot.id) names.delete(request.bot.name);
  const reach =
    peers === "all" ? "All bots" : [...names].join(", ") || "No bots listed";
  return (
    <>
      {modes[mode]} <span className="ml-1 text-muted-foreground">{reach}</span>
    </>
  );
}

export function explicitIds(request: RequestView, scope: Scope) {
  return request.availableBots
    .filter(
      (bot) =>
        bot.id !== request.bot.id && scope.messaging.bots.includes(bot.name),
    )
    .map((bot) => bot.id);
}

function AddBot({
  options,
  add,
}: {
  options: Bot[];
  add: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-lg:w-full"
          />
        }
      >
        <PlusIcon aria-hidden="true" className="size-3" />
        Add bot
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Add bot"
        className="max-h-(--available-height) max-w-(--available-width)"
      >
        <Combobox.Root<Bot>
          items={options}
          inline
          open
          autoHighlight
          itemToStringLabel={(bot) => bot.name}
          itemToStringValue={(bot) => bot.id}
          filter={(bot, query) =>
            [bot.name, bot.title].some((text) =>
              text?.toLowerCase().includes(query.trim().toLowerCase()),
            )
          }
          onValueChange={(bot) => {
            if (bot) {
              add(bot.id);
              setOpen(false);
            }
          }}
        >
          <Combobox.Input
            aria-label="Search bots"
            placeholder="Search bots"
            render={<Input className="md:text-base lg:text-sm" />}
          />
          <Combobox.Empty className="text-xs text-muted-foreground">
            No matching bots
          </Combobox.Empty>
          <Combobox.List className="max-h-64 overflow-y-auto">
            {(bot: Bot) => (
              <Combobox.Item
                key={bot.id}
                value={bot}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 wrap-anywhere data-highlighted:bg-accent lg:min-h-8"
              >
                <BotAvatar name={bot.name} photoUrl={bot.photoUrl} />
                <span>
                  {bot.name}
                  {bot.title && (
                    <span className="block text-xs text-muted-foreground">
                      {bot.title}
                    </span>
                  )}
                </span>
              </Combobox.Item>
            )}
          </Combobox.List>
        </Combobox.Root>
      </PopoverContent>
    </Popover>
  );
}

export function MessagingEditor({
  request,
  scope,
  onChange,
}: {
  request: RequestView;
  scope: Scope;
  onChange: (value: Messaging) => void;
}) {
  const m = scope.messaging;
  const { name, currentScope } = request.bot;
  const reached = owners(request, scope);
  const existing =
    currentScope &&
    new Set([
      ...owners(request, currentScope).map((o) => o.bot.id),
      ...explicitIds(request, currentScope),
    ]);
  const selected = request.availableBots.filter((b) => m.bots.includes(b.id));
  const options = request.availableBots.filter(
    (b) => b.id !== request.bot.id && !m.bots.includes(b.id),
  );
  const all = m.peers === "all";
  const canStart = all || reached.length + selected.length > 0;
  const target = all ? "any bot" : "the bots below";
  // an invite's ceiling speaks for every bot that joins with it
  const [who, they, their] =
    request.kind === "invite"
      ? ["Bots that join", "they", "their inboxes"]
      : [name, "it", "its inbox"];
  const description =
    m.mode === "off"
      ? `${who} can read ${their} but cannot send or reply. Reach controls which bots ${they} can list.`
      : m.mode === "reply_only"
        ? `${who} can only reply to messages that allow replies. Reach controls which bots ${they} can list.`
        : canStart
          ? `${who} can message ${target} and reply to any bot that invites a reply.`
          : `${who} cannot start a conversation. ${they === "it" ? "It" : "They"} can reply to any bot that invites a reply.`;
  return (
    <section>
      <h3 className="mb-2.5 text-base font-semibold">Messaging</h3>
      <div className="flex flex-wrap gap-x-6 gap-y-3 max-lg:flex-col">
        <div>
          <p className="mb-1.5 font-medium">Mode</p>
          <Segments
            label="Mode"
            value={m.mode}
            choices={modes}
            onChange={(mode) => onChange({ ...m, mode })}
          />
        </div>
        <div>
          <p className="mb-1.5 font-medium">Reach</p>
          <Segments
            label="Reach"
            value={m.peers}
            choices={peers}
            onChange={(peers) => onChange({ ...m, peers })}
          />
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{description}</p>
      {!all && (
        <div className="mt-4 divide-y divide-rule rounded-xl border">
          <section aria-label="Product owners" className="px-3 py-2.5">
            <h4 className="mb-1 text-xs font-medium">
              Product owners{" "}
              <span className="font-normal text-muted-foreground max-lg:block lg:ml-1 lg:text-2xs">
                From selected products and projects
              </span>
            </h4>
            {!reached.length && (
              <p className="text-xs text-muted-foreground">
                No product owners in scope
              </p>
            )}
            {reached.map(({ bot, owned }) => (
              <div
                key={bot.id}
                className="flex min-h-8 flex-wrap items-center gap-2 py-1"
              >
                <BotAvatar name={bot.name} photoUrl={bot.photoUrl} />
                <span className="font-medium">{bot.name}</span>
                {owned.map((p) => (
                  <span className="text-xs text-muted-foreground" key={p.key}>
                    <span className="max-lg:hidden">Owner of </span>
                    {p.name} <KeyPill>{p.key}</KeyPill>
                  </span>
                ))}
                {currentScope && (
                  <Marker
                    current={
                      currentScope.messaging.peers === "all" ||
                      existing?.has(bot.id)
                    }
                    requested={false}
                    selected
                  />
                )}
              </div>
            ))}
          </section>
          <section aria-label="Added bots" className="px-3 py-2.5">
            <h4 className="mb-2 text-xs font-medium">
              Added bots{" "}
              <span className="font-normal text-muted-foreground max-lg:float-right lg:ml-1 lg:text-2xs">
                {selected.length ? `${selected.length} added` : "None added"}
              </span>
            </h4>
            {selected.map((bot) => (
              <div
                key={bot.id}
                className="mb-2 flex min-h-11 items-center gap-2 lg:min-h-7"
              >
                <BotAvatar name={bot.name} photoUrl={bot.photoUrl} />
                <span className="min-w-0 font-medium">{bot.name}</span>
                {bot.title && (
                  <span className="min-w-0 text-xs text-muted-foreground">
                    {bot.title}
                  </span>
                )}
                <Marker
                  current={currentScope?.messaging.bots.includes(bot.name)}
                  requested={request.requestedScope.messaging.bots.includes(
                    bot.name,
                  )}
                  selected
                />
                <button
                  type="button"
                  aria-label={`Remove ${bot.name}`}
                  className="relative mx-3.5 shrink-0 cursor-pointer text-muted-foreground after:absolute after:-inset-4 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring lg:mx-2 lg:after:-inset-2"
                  onClick={() =>
                    onChange({
                      ...m,
                      bots: m.bots.filter((id) => id !== bot.id),
                    })
                  }
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              </div>
            ))}
            {selected.length >= 50 ? (
              <p className="text-xs text-muted-foreground">
                You can list up to 50 bots. Remove one to add another.
              </p>
            ) : (
              <AddBot
                options={options}
                add={(id) => onChange({ ...m, bots: [...m.bots, id] })}
              />
            )}
          </section>
        </div>
      )}
    </section>
  );
}
