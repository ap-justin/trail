import {
  BanIcon,
  CircleCheckIcon,
  ClockIcon,
  KeyRoundIcon,
  LockIcon,
  type LucideIcon,
  MinusIcon,
  PlusIcon,
  ServerIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { AppLink, textLinkFocus } from "@/components/app-link";
import {
  BotAvatar,
  explicitIds,
  MessagingEditor,
  MessagingSummary,
  messagingRows,
} from "@/components/bot-access-messaging";
import {
  accessLabel,
  finalSelection,
  levelOf,
  type Selection,
  TrackerEditor,
} from "@/components/bot-access-scope";
import {
  EmptyState,
  ErrorState,
  LoadingRegion,
  SkeletonBlock,
} from "@/components/states";
import { KeyPill } from "@/components/text";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  BotAccessApproveRequest,
  BotAccessOwnerRequestView as RequestView,
  BotAccessScopeView as Scope,
  ServerInviteView,
} from "@/lib/api-types";
import { paths } from "@/lib/paths";
import {
  daysUntil,
  formatDayTime,
  formatFullDay,
  formatRelative,
  localYmd,
} from "@/lib/time";
import { useMinuteClock } from "@/lib/use-minute-clock";
import { cn } from "@/lib/utils";

type Props = {
  request: RequestView;
  ownerName: string;
  pending: "approve" | "deny" | null;
  error: { code: string; message: string; retryAfter?: number | null } | null;
  onApprove: (body: BotAccessApproveRequest) => void;
  onDeny: () => void;
  onClearError: () => void;
  /** The server invite behind the request, from the owner's invite list, once loaded. */
  invite?: ServerInviteView;
  /** How the invite list behind `invite` is loading; absent when the page doesn't ask for it. */
  inviteStatus?: InviteStatus;
  onRetryInvite?: () => void;
};

type InviteStatus = "pending" | "error" | "success";

function focusResult(element: HTMLElement | null) {
  element?.focus();
}

function Terminal({
  icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
}) {
  return (
    <section tabIndex={-1} ref={focusResult} aria-label={title}>
      <EmptyState
        icon={icon}
        title={title}
        description={children}
        className={cn(
          "min-h-[75dvh] wrap-anywhere before:flex-1 after:flex-1 [&_[data-slot=empty-title]]:text-base [&_[data-slot=empty-description]]:text-sm",
          icon === BanIcon && "[&_[data-slot=empty-icon]]:text-destructive",
        )}
        action={
          <AppLink href={paths.feed} className={buttonVariants()}>
            Go to feed
          </AppLink>
        }
      />
    </section>
  );
}

export function BotAccessExpired({ name }: { name?: string }) {
  return (
    <Terminal icon={ClockIcon} title="This approval link has expired">
      Bot access requests expire after 10 minutes and can only be used once. Ask{" "}
      {name || "the bot"} to start a new request in OpenBot.
    </Terminal>
  );
}
export function BotAccessForbidden({
  ownerName,
  handle,
}: {
  ownerName: string;
  handle: string;
}) {
  return (
    <Terminal icon={LockIcon} title="Owner access required">
      Only the trail owner ({ownerName}) can review and approve bot access
      requests. Signed in as{" "}
      <span className="font-mono text-xs">
        {handle.includes("@") ? handle : `@${handle}`}
      </span>
      .
    </Terminal>
  );
}

function InboxNote({
  request,
  name,
  mobile = false,
}: {
  request: RequestView;
  name: string;
  mobile?: boolean;
}) {
  return (
    <div className="rounded-xl bg-muted p-3 text-xs text-muted-foreground">
      {!mobile && (
        <h4 className="mb-1 font-medium text-foreground">Inbox delivery</h4>
      )}
      {request.kind === "signup"
        ? `After claiming its key, ${name} can set up an inbox webhook for real-time messages.`
        : `${name} can receive messages through an inbox webhook even when sending is off.`}
    </div>
  );
}

function Details({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

/** A server invite's mark: the server icon on an accent square, 36px on request pages, 32px (`small`) on the invite list. */
export function ServerMark({ small = false }: { small?: boolean }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-md bg-accent text-muted-foreground",
        small ? "size-8" : "size-9",
      )}
    >
      <ServerIcon aria-hidden="true" className="size-4" />
    </span>
  );
}

function Note({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="rounded-xl bg-muted p-3 text-xs text-muted-foreground">
      {title && <h4 className="mb-1 font-medium text-foreground">{title}</h4>}
      {children}
    </div>
  );
}

function TokenNote({ mobile = false }: { mobile?: boolean }) {
  return (
    <Note title={mobile ? undefined : "Invite token"}>
      The token goes to the bot that asked, which shares it with bots on its
      server. You see only its first characters.
    </Note>
  );
}

/** `in 10 days`, `in 1 day`, or `today`, by the viewer's calendar. */
function inDays(iso: string, now: Date) {
  const days = daysUntil(localYmd(new Date(iso)), now);
  if (days <= 0) return "today";
  return `in ${days} ${days === 1 ? "day" : "days"}`;
}

const detailsList =
  "grid grid-cols-[--spacing(24)_minmax(0,1fr)] gap-y-2.5 rounded-xl border p-3.5 lg:grid-cols-[--spacing(30)_minmax(0,1fr)] lg:gap-y-3 lg:px-5 lg:py-4";

function productName(request: RequestView, key: string) {
  return (
    <div key={key}>
      {request.availableProducts.find((p) => p.key === key)?.name}{" "}
      <KeyPill>{key}</KeyPill>
    </div>
  );
}

function projectName(request: RequestView, slug: string) {
  return (
    <div key={slug}>
      {request.availableProjects.find((p) => p.slug === slug)?.name}{" "}
      <span className="font-mono text-xs text-muted-foreground">{slug}</span>
    </div>
  );
}

function ScopeDetails({
  request,
  scope,
}: {
  request: RequestView;
  scope: Scope;
}) {
  return (
    <>
      {!scope.inboxOnly && (
        <>
          <Details label="Products">
            {scope.products === null
              ? "All products"
              : scope.products.length
                ? scope.products.map((key) => productName(request, key))
                : "None"}
          </Details>
          <Details label="Projects">
            {scope.projects === null
              ? "All projects"
              : scope.projects.length
                ? scope.projects.map((slug) => projectName(request, slug))
                : "None"}
          </Details>
          <Details label="Actions">
            <span className="font-mono text-xs">
              {scope.actions?.join(", ") ?? "All actions"}
            </span>
          </Details>
        </>
      )}
      <Details label="Messaging">
        <MessagingSummary request={request} scope={scope} />
      </Details>
    </>
  );
}

/** What the request asked for that the invite's ceiling cut from the approved scope. */
function notGranted(request: RequestView, scope: Scope): ReactNode[] {
  const asked = request.requestedScope;
  if (asked.inboxOnly) return [];
  if (scope.inboxOnly) return [<div key="all">Product and project access</div>];
  const cut = <T extends string>(
    requested: T[] | null,
    approved: T[] | null,
  ): T[] | "rest" =>
    approved === null
      ? []
      : requested === null
        ? "rest"
        : requested.filter((value) => !approved.includes(value));
  const products = cut(asked.products, scope.products);
  const projects = cut(asked.projects, scope.projects);
  const actions = cut(asked.actions, scope.actions);
  return [
    ...(products === "rest"
      ? [<div key="products">All other products</div>]
      : products.map((key) => productName(request, key))),
    ...(projects === "rest"
      ? [<div key="projects">All other projects</div>]
      : projects.map((slug) => projectName(request, slug))),
    ...(actions === "rest"
      ? [<div key="actions">All other actions</div>]
      : actions.length
        ? [
            <div key="actions" className="font-mono text-xs">
              {actions.join(", ")}
            </div>,
          ]
        : []),
  ];
}

function ResultLinks({ invites }: { invites: boolean }) {
  return (
    <div className="mt-1 flex gap-2 max-lg:flex-col lg:mt-2">
      {invites ? (
        <>
          <AppLink
            href={paths.serverInvites}
            className={buttonVariants({ size: "lg" })}
          >
            View server invites
          </AppLink>
          <AppLink
            href={paths.feed}
            className={buttonVariants({ variant: "outline", size: "lg" })}
          >
            Go to feed
          </AppLink>
        </>
      ) : (
        <AppLink href={paths.feed} className={buttonVariants({ size: "lg" })}>
          Go to feed
        </AppLink>
      )}
    </div>
  );
}

function SuccessHeading({ children }: { children: ReactNode }) {
  return (
    <h2
      tabIndex={-1}
      ref={focusResult}
      className="scroll-mt-16 text-lg font-semibold lg:text-xl"
    >
      <CircleCheckIcon
        aria-hidden="true"
        className="mr-2 inline size-4.5 text-success"
      />
      {children}
    </h2>
  );
}

/** When it was approved, after who by. */
function DecidedAt({ at, now }: { at: string | null; now: Date }) {
  if (!at) return null;
  return (
    <>
      {" "}
      <span className="ml-1">{formatRelative(at, now)}</span>
    </>
  );
}

function InviteApproved({
  request,
  ownerName,
  scope,
  invite,
  inviteStatus,
  onRetryInvite,
  now,
}: {
  request: RequestView;
  ownerName: string;
  scope: Scope;
  invite?: ServerInviteView;
  inviteStatus?: InviteStatus;
  onRetryInvite?: () => void;
  now: Date;
}) {
  const { bot, decidedAt, inviteSettings } = request;
  // The invite exists once the bot that asked collects it; its prefix, expiry and limit then come from the invite list.
  const collected = request.invite !== null;
  const loading = collected && !invite && inviteStatus === "pending";
  const failed =
    collected &&
    !invite &&
    inviteStatus === "error" &&
    onRetryInvite !== undefined;
  const maxBots = invite ? invite.maxBots : inviteSettings?.maxBots;
  const days = inviteSettings?.expiresInDays;
  return (
    <article className="mx-auto grid w-full max-w-140 gap-4 px-4 py-4 wrap-anywhere lg:px-6 lg:py-12">
      <header className="flex gap-3">
        <ServerMark />
        <div>
          <SuccessHeading>Invite approved for {bot.name}</SuccessHeading>
          <p className="text-xs text-muted-foreground">
            Approved by {ownerName}
            <DecidedAt at={decidedAt} now={now} />
          </p>
        </div>
      </header>
      <dl className={detailsList}>
        <Details label="Invite token">
          {collected ? (
            <>
              <p className="font-medium text-success">
                Sent to the bot that asked
              </p>
              {invite ? (
                <p className="font-mono text-xs">
                  trail_inv_{invite.tokenPrefix}
                </p>
              ) : (
                loading && <SkeletonBlock className="mt-1.5 w-32" />
              )}
            </>
          ) : (
            <>
              <p className="font-medium text-success">Ready to collect</p>
              <p className="text-xs text-muted-foreground">
                The bot that asked collects it once from OpenBot.
              </p>
            </>
          )}
        </Details>
        {!failed && (
          <>
            <Details label="Expires">
              {invite ? (
                <>
                  {formatFullDay(new Date(invite.expiresAt))}{" "}
                  <span className="ml-1 text-muted-foreground">
                    {inDays(invite.expiresAt, now)}
                  </span>
                </>
              ) : loading ? (
                <LoadingRegion className="py-1">
                  <SkeletonBlock className="w-40" />
                </LoadingRegion>
              ) : !collected && days ? (
                `${days} ${days === 1 ? "day" : "days"} after it is collected`
              ) : null}
            </Details>
            <Details label="Max bots">
              {loading ? (
                <SkeletonBlock className="my-1 w-8" />
              ) : maxBots == null ? (
                "No limit"
              ) : (
                maxBots
              )}
            </Details>
          </>
        )}
        <Details label="Ceiling">{accessLabel(scope)}</Details>
        <ScopeDetails request={request} scope={scope} />
      </dl>
      {failed && onRetryInvite && (
        <ErrorState
          title="Couldn't load the invite"
          description="Its token prefix, expiry and bot limit come from your server invites. Check your connection, then try again."
          onRetry={onRetryInvite}
          className="rounded-xl border"
        />
      )}
      <Note title="Bots join on their own">
        Bots on {bot.name} use the token to join and get their keys at once, up
        to this ceiling. You’ll see each one under People, Server invites.
      </Note>
      <ResultLinks invites />
    </article>
  );
}

function Approved({
  request,
  ownerName,
  scope,
  invite,
  now,
}: {
  request: RequestView;
  ownerName: string;
  scope: Scope;
  invite?: ServerInviteView;
  now: Date;
}) {
  const { bot, decidedAt } = request;
  const name = request.approvedName ?? bot.name;
  const signup = request.kind === "signup";
  const claimed = request.status === "claimed";
  // Approved at once through a server invite, with no code.
  const via = request.invite;
  const key = signup
    ? invite?.bots.find((b) => b.actorId === bot.id)?.keyPrefix
    : bot.keyPrefix;
  const clipped = via ? notGranted(request, scope) : [];
  return (
    <article className="mx-auto grid w-full max-w-140 gap-4 px-4 py-4 wrap-anywhere lg:px-6 lg:py-12">
      <header className="flex gap-3">
        <BotAvatar name={name} photoUrl={bot.photoUrl} large />
        <div>
          <SuccessHeading>
            {signup ? "Access approved for" : "Permissions updated for"} {name}
          </SuccessHeading>
          {via ? (
            <p className="text-xs text-muted-foreground">
              Approved through invite{" "}
              <AppLink
                href={paths.serverInvites}
                className={cn(
                  textLinkFocus,
                  "font-medium text-foreground underline underline-offset-2",
                )}
              >
                {via.name}
              </AppLink>
              {decidedAt && (
                <>
                  {" "}
                  <span className="ml-1">{formatDayTime(decidedAt, now)}</span>
                </>
              )}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Approved by {ownerName}
              <DecidedAt at={decidedAt} now={now} />
            </p>
          )}
        </div>
      </header>
      <dl className={detailsList}>
        <Details label="Bot">
          <span className="font-medium">{name}</span>{" "}
          <span className="text-xs text-muted-foreground max-lg:block">
            {bot.title}
          </span>
          {bot.label && (
            <p className="font-mono text-xs text-muted-foreground">
              {bot.label}
            </p>
          )}
        </Details>
        {via && (
          <Details label="Key">
            {key ? (
              <span className="font-mono text-xs">trail_{key}</span>
            ) : (
              <span className="font-medium text-success">
                {claimed ? "Claimed" : "Ready to claim"}
              </span>
            )}
          </Details>
        )}
        <Details label="Access level">{accessLabel(scope)}</Details>
        <ScopeDetails request={request} scope={scope} />
        {!via && (
          <Details label="Key status">
            <span className="font-medium text-success">
              {signup
                ? claimed
                  ? "Claimed"
                  : "Ready to claim"
                : "Active (unchanged)"}
            </span>
            {signup && !claimed && (
              <p className="text-xs text-muted-foreground">
                {name} can claim its key once from OpenBot.
              </p>
            )}
            {!signup && <p className="font-mono text-xs">{bot.keyPrefix}</p>}
          </Details>
        )}
        {clipped.length > 0 && (
          <>
            <dt className="mt-0.5 border-t pt-3 text-xs text-muted-foreground">
              Not granted
            </dt>
            <dd className="mt-0.5 min-w-0 border-t pt-3">
              {clipped}
              <p className="text-xs text-muted-foreground">
                Outside the invite’s ceiling
              </p>
            </dd>
          </>
        )}
      </dl>
      {via ? (
        <Note title="Wider access needs your code">
          If {name} asks for more than {via.name} allows, the request comes to
          you with a code, like any other.
        </Note>
      ) : (
        <InboxNote request={request} name={name} />
      )}
      <ResultLinks invites={!!via} />
    </article>
  );
}

function Summary({
  request,
  scope,
  from,
}: {
  request: RequestView;
  scope: Scope;
  from?: Scope;
}) {
  const rows = (s: Scope) =>
    [
      ["Products", s.products ?? ["All products"]],
      ["Projects", s.projects ?? ["All projects"]],
      ["Actions", s.actions ?? ["All actions"]],
      ...messagingRows(request, s),
    ] as const;
  const previous = from && rows(from);
  return (
    <div className="grid gap-1.5 text-xs">
      <p className="font-semibold text-foreground">{accessLabel(scope)}</p>
      {scope.inboxOnly && <p>No product or project access.</p>}
      {rows(scope).map(([label, values], i) => {
        const before: readonly string[] = previous?.[i]?.[1] ?? values;
        const after: readonly string[] = values;
        const retained = after.filter((v) => before.includes(v));
        const added = after.filter((v) => !before.includes(v));
        const removed = before.filter((v) => !after.includes(v));
        if (!after.length && !before.length) return null;
        return (
          <p key={label} className="flex flex-wrap items-baseline gap-x-1.5">
            <span className="text-muted-foreground">{label}</span>
            <span className={cn(i < 3 && "font-mono")}>
              {retained.join(", ")}
              {added.length > 0 && (
                <span className="block text-success">
                  <PlusIcon aria-label="Added" className="mr-1 inline size-3" />
                  {added.join(", ")}
                </span>
              )}
              {removed.length > 0 && (
                <span className="block text-destructive line-through">
                  <MinusIcon
                    aria-label="Removed"
                    className="mr-1 inline size-3"
                  />
                  {removed.join(", ")}
                </span>
              )}
            </span>
          </p>
        );
      })}
    </div>
  );
}

function Comparison({
  request,
  current,
}: {
  request: RequestView;
  current: Scope;
}) {
  return (
    <div>
      <div className="grid gap-2.5 lg:grid-cols-2 lg:gap-3">
        <div className="rounded-xl bg-muted p-3.5 text-muted-foreground">
          <h3 className="mb-1.5 text-xs">Current access</h3>
          <Summary request={request} scope={current} />
        </div>
        <section
          aria-label="Requested access"
          className="rounded-xl border p-3.5"
        >
          <h3 className="mb-1.5 text-xs font-medium">Requested access</h3>
          <Summary
            request={request}
            scope={request.requestedScope}
            from={current}
          />
        </section>
      </div>
      <p className="mt-2.5 flex gap-2 text-xs text-muted-foreground">
        <KeyRoundIcon className="size-3.5 shrink-0" aria-hidden="true" />
        {request.bot.name} keeps its existing key and any inbox webhooks.
      </p>
    </div>
  );
}

function formatCode(input: string) {
  const code = input
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, 8);
  return code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint: ReactNode;
  error: string | false | undefined;
  children: ReactNode;
}) {
  return (
    <div>
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <p id={`${id}-hint`} className="mb-1.5 text-xs text-muted-foreground">
        {hint}
      </p>
      {children}
      <p role="alert" id={`${id}-error`} className="text-xs text-destructive">
        {error}
      </p>
    </div>
  );
}

function InviteFields({
  id,
  name,
  onName,
  maxBots,
  onMaxBots,
  days,
  onDays,
  errors,
}: {
  id: string;
  name: string;
  onName: (value: string) => void;
  maxBots: string;
  onMaxBots: (value: string) => void;
  days: string;
  onDays: (value: string) => void;
  errors: Record<"name" | "maxBots" | "days", string | false | undefined>;
}) {
  const valid = /^\d+$/.test(days) && +days >= 1 && +days <= 365;
  const ends = valid
    ? formatFullDay(new Date(Date.now() + Number(days) * 86_400_000))
    : null;
  const input = "md:text-base lg:h-9 lg:text-sm";
  const field = (key: string) => ({
    id: `${id}-${key}`,
    "aria-describedby": `${id}-${key}-hint ${id}-${key}-error`,
  });
  return (
    <>
      <Field
        id={`${id}-invite`}
        label="Invite name"
        hint="Shown on each bot that joins with it"
        error={errors.name}
      >
        <Input
          {...field("invite")}
          value={name}
          maxLength={80}
          autoComplete="off"
          className={input}
          onChange={(e) => onName(e.currentTarget.value)}
          aria-invalid={!!errors.name}
        />
      </Field>
      <Field
        id={`${id}-max`}
        label="Max bots"
        hint={
          <>
            <span className="lg:hidden">Empty for no limit</span>
            <span className="max-lg:hidden">Leave empty for no limit</span>
          </>
        }
        error={errors.maxBots}
      >
        <Input
          {...field("max")}
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          value={maxBots}
          className={input}
          onChange={(e) => onMaxBots(e.currentTarget.value)}
          aria-invalid={!!errors.maxBots}
        />
      </Field>
      <Field
        id={`${id}-days`}
        label="Expires after"
        hint={`1 to 365 days.${ends ? ` Ends ${ends}.` : ""}`}
        error={errors.days}
      >
        <div className="relative">
          <Input
            {...field("days")}
            type="number"
            inputMode="numeric"
            min={1}
            max={365}
            step={1}
            value={days}
            className={cn(input, "pr-12")}
            onChange={(e) => onDays(e.currentTarget.value)}
            aria-invalid={!!errors.days}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground"
          >
            days
          </span>
        </div>
      </Field>
    </>
  );
}

function Form({
  request,
  minutes,
  error,
  pending,
  onClearError,
  onApprove,
  onDeny,
}: Props & { minutes: number }) {
  const { bot, requestedScope: original } = request;
  const signup = request.kind === "signup";
  const asked = request.kind === "invite" ? request.inviteSettings : null;
  const invite = asked !== null;
  const kind = invite
    ? "Server invite"
    : signup
      ? "New bot signup"
      : "Permission change";
  const [name, setName] = useState(bot.name);
  const [inviteName, setInviteName] = useState(asked?.name ?? "");
  const [maxBots, setMaxBots] = useState(String(asked?.maxBots ?? ""));
  const [days, setDays] = useState(String(asked?.expiresInDays ?? ""));
  const [code, setCode] = useState("");
  const [level, setLevel] = useState(() => levelOf(original));
  const [selection, setSelection] = useState<Selection>(() =>
    levelOf(original) === "scoped"
      ? {
          products: original.products,
          projects: original.projects,
          actions: original.actions,
        }
      : { products: [], projects: [], actions: [] },
  );
  const [messaging, setMessaging] = useState(() => ({
    ...original.messaging,
    bots: explicitIds(request, original),
  }));
  const [invalid, setInvalid] = useState<string[]>([]);
  const form = useRef<HTMLFormElement>(null);
  const id = useId();
  const scope: Scope = { ...finalSelection(level, selection), messaging };
  const busy = pending !== null;
  const retry = error?.retryAfter;
  const wrongCode = error?.code === "invalid_user_code";
  const duplicate =
    signup &&
    error?.code === "conflict" &&
    error.message.startsWith("a bot named ");
  const problems = {
    code: code.length === 9 ? undefined : "enter the 8-character code",
    name: signup && !name.trim() ? "required" : undefined,
    inviteName: invite && !inviteName.trim() ? "required" : undefined,
    maxBots:
      invite && maxBots !== "" && !(/^\d+$/.test(maxBots) && +maxBots >= 1)
        ? "enter a whole number of at least 1, or leave empty"
        : undefined,
    days:
      invite && !(/^\d+$/.test(days) && +days >= 1 && +days <= 365)
        ? "enter a whole number from 1 to 365"
        : undefined,
    target:
      level === "scoped" &&
      scope.products?.length === 0 &&
      scope.projects?.length === 0
        ? "pick at least one product or project"
        : undefined,
    actions:
      level === "scoped" && scope.actions?.length === 0
        ? "pick at least one action"
        : undefined,
  };
  const codeError = wrongCode
    ? "code does not match"
    : invalid.includes("code") && problems.code;
  const nameError = duplicate
    ? "already taken by another bot"
    : invalid.includes("name") && problems.name;
  useEffect(() => {
    if (invalid.length || wrongCode || duplicate)
      form.current
        ?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?.focus();
  }, [invalid, wrongCode, duplicate]);
  const expiry = `in ${minutes} min`;
  const detail = bot.keyPrefix ?? bot.label;
  return (
    <div className="grid gap-x-12 px-4 pt-4 pb-10 wrap-anywhere lg:grid-cols-[minmax(0,--spacing(170))_--spacing(70)] lg:justify-between lg:pt-7 lg:pr-6 lg:pl-8">
      <form
        ref={form}
        className={cn(
          "grid min-w-0 grid-cols-1 gap-6",
          signup || invite ? "lg:gap-7" : "lg:gap-6.5",
        )}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || retry) return;
          const failed = Object.keys(problems).filter(
            (key) => problems[key as keyof typeof problems],
          );
          setInvalid(failed);
          if (failed.length) return;
          const finalMessaging = {
            ...messaging,
            bots: messaging.peers === "all" ? [] : messaging.bots,
          };
          onApprove({
            userCode: code,
            ...(signup ? { name: name.trim() } : {}),
            scope: scope.inboxOnly
              ? { inboxOnly: true, messaging: finalMessaging }
              : { ...scope, messaging: finalMessaging },
            ...(invite
              ? {
                  invite: {
                    name: inviteName.trim(),
                    maxBots: maxBots === "" ? null : Number(maxBots),
                    expiresInDays: Number(days),
                  },
                }
              : {}),
          });
        }}
      >
        <div>
          {invite ? (
            <header className="flex items-start gap-3">
              <ServerMark />
              <div>
                <h2 className="text-lg leading-tight font-semibold lg:text-xl">
                  Approve server invite
                </h2>
                <p className="mt-1 text-xs text-muted-foreground lg:text-sm">
                  Bots that join with this invite get access at once, up to the
                  ceiling below.
                </p>
              </div>
            </header>
          ) : (
            <header className="flex items-start gap-3">
              <BotAvatar name={bot.name} photoUrl={bot.photoUrl} large />
              <div>
                <h2 className="text-lg leading-tight font-semibold lg:text-xl">
                  {signup ? "Approve" : "Update permissions for"} {bot.name}
                </h2>
                <p className="mt-1 text-xs text-muted-foreground lg:text-sm">
                  {bot.title && <span className="mr-1">{bot.title}</span>}{" "}
                  <span className="font-mono text-xs">{detail}</span>
                </p>
              </div>
            </header>
          )}
          <div className="mt-3 rounded-xl bg-muted px-3 py-2.5 text-xs text-muted-foreground lg:hidden">
            <div className="flex justify-between gap-2">
              <span>{kind}</span>
              <span>Expires {expiry}</span>
            </div>
            {request.kind === "scope_edit" && bot.label && (
              <p className="mt-1 font-mono">{bot.label}</p>
            )}
            {signup && (
              <p className="mt-1.5">
                Messaging requested{" "}
                <span className="ml-1 text-foreground">
                  <MessagingSummary request={request} scope={original} />
                </span>
              </p>
            )}
          </div>
        </div>
        {bot.currentScope && (
          <Comparison request={request} current={bot.currentScope} />
        )}
        <div className="grid gap-4 lg:grid-cols-2 lg:gap-5">
          <div>
            <label htmlFor={id} className="font-medium">
              Verification code
            </label>
            <p
              id={`${id}-hint`}
              className="mb-1.5 text-xs text-muted-foreground"
            >
              Only approval requires a code.
            </p>
            <Input
              id={id}
              value={code}
              onChange={(e) => {
                setCode(formatCode(e.currentTarget.value));
                if (wrongCode) onClearError();
              }}
              placeholder="ABCD-EFGH"
              className="font-mono tracking-wider md:text-base lg:h-9 lg:text-sm"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              aria-invalid={!!codeError}
              aria-describedby={`${id}-hint ${id}-error`}
            />
            <p
              role="alert"
              id={`${id}-error`}
              className="text-xs text-destructive"
            >
              {codeError}
            </p>
          </div>
          {signup && (
            <div>
              <label htmlFor={`${id}-name`} className="font-medium">
                Bot display name
              </label>
              <p
                id={`${id}-name-hint`}
                className="mb-1.5 text-xs text-muted-foreground"
              >
                Rename if another bot uses this name
              </p>
              <Input
                id={`${id}-name`}
                value={name}
                maxLength={200}
                autoComplete="off"
                className="md:text-base lg:h-9 lg:text-sm"
                onChange={(e) => {
                  setName(e.currentTarget.value);
                  if (duplicate) onClearError();
                }}
                aria-invalid={!!nameError}
                aria-describedby={`${id}-name-hint ${id}-name-error`}
              />
              <p
                role="alert"
                id={`${id}-name-error`}
                className="text-xs text-destructive"
              >
                {nameError}
              </p>
            </div>
          )}
          {invite && (
            <InviteFields
              id={id}
              name={inviteName}
              onName={setInviteName}
              maxBots={maxBots}
              onMaxBots={setMaxBots}
              days={days}
              onDays={setDays}
              errors={{
                name: invalid.includes("inviteName") && problems.inviteName,
                maxBots: invalid.includes("maxBots") && problems.maxBots,
                days: invalid.includes("days") && problems.days,
              }}
            />
          )}
        </div>
        <TrackerEditor
          request={request}
          level={level}
          onLevel={setLevel}
          selection={selection}
          onChange={setSelection}
          targetError={invalid.includes("target") ? problems.target : undefined}
          actionError={
            invalid.includes("actions") ? problems.actions : undefined
          }
        />
        <MessagingEditor
          request={request}
          scope={scope}
          onChange={setMessaging}
        />
        <div className="lg:hidden">
          {invite ? (
            <TokenNote mobile />
          ) : (
            <InboxNote mobile request={request} name={bot.name} />
          )}
        </div>
        <div>
          <div className="flex gap-2 max-lg:flex-col lg:gap-2.5">
            <Button
              type="submit"
              size="lg"
              aria-disabled={busy || !!retry}
              aria-busy={pending === "approve"}
              aria-describedby={`${id}-status`}
            >
              {invite || signup
                ? pending === "approve"
                  ? "Approving…"
                  : invite
                    ? "Approve invite"
                    : "Approve signup"
                : pending === "approve"
                  ? "Updating…"
                  : "Update permissions"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="text-destructive"
              aria-disabled={busy}
              aria-busy={pending === "deny"}
              onClick={() => {
                if (!busy) onDeny();
              }}
            >
              {pending === "deny" ? "Denying…" : "Deny"}
            </Button>
          </div>
          <p
            role="status"
            id={`${id}-status`}
            className="text-xs text-destructive"
          >
            {!wrongCode && !duplicate && error?.message}
            {retry
              ? ` Try approving again in ${retry} ${retry === 1 ? "second" : "seconds"}.`
              : null}
          </p>
        </div>
      </form>
      <aside className="sticky top-19 hidden min-w-0 self-start lg:block">
        <h3 className="mb-3 text-base font-semibold">Request details</h3>
        <dl className="mb-5 grid grid-cols-[--spacing(22)_minmax(0,1fr)] gap-y-2.5 text-xs">
          <Details label="Type">{kind}</Details>
          {/* an invite request's bot is the invite's name, not an agent, so it gets no Bot row */}
          {!signup && !invite && (
            <Details label="Bot">
              <span className="flex items-center gap-1.5">
                <BotAvatar name={bot.name} photoUrl={bot.photoUrl} />
                {bot.name}
              </span>
            </Details>
          )}
          {bot.keyPrefix && (
            <Details label="Current key">
              <span className="font-mono">{bot.keyPrefix}</span>
            </Details>
          )}
          {bot.label && (
            <Details label="Agent ID">
              <span className="font-mono">{bot.label}</span>
            </Details>
          )}
          <Details label="Expires">
            {expiry}{" "}
            <span className="text-muted-foreground">
              (
              {new Date(request.expiresAt).toLocaleTimeString(undefined, {
                hour: "numeric",
                minute: "2-digit",
              })}
              )
            </span>
          </Details>
          {(signup || invite) && (
            <Details label="Requested">
              <Summary request={request} scope={original} />
            </Details>
          )}
          {asked && (
            <>
              <Details label="Max bots">{asked.maxBots ?? "No limit"}</Details>
              <Details label="Lasts">
                {asked.expiresInDays}{" "}
                {asked.expiresInDays === 1 ? "day" : "days"}
              </Details>
            </>
          )}
        </dl>
        {invite ? (
          <TokenNote />
        ) : (
          <InboxNote request={request} name={bot.name} />
        )}
      </aside>
    </div>
  );
}

export function BotAccessView(props: Props) {
  const { request, ownerName } = props;
  const { bot, status, approvedScope } = request;
  const now = useMinuteClock(undefined);
  const deadline = Date.parse(request.expiresAt);
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    const timeout = setTimeout(() => setElapsed(true), deadline - Date.now());
    return () => clearTimeout(timeout);
  }, [deadline]);
  const minutes = Math.ceil((deadline - now.getTime()) / 60000);
  const expired = request.expired || elapsed || minutes <= 0;
  if (status === "denied")
    return (
      <Terminal
        icon={BanIcon}
        title={
          request.deniedForWrongCodes
            ? "Request denied after 5 wrong codes"
            : "Request denied"
        }
      >
        {request.deniedForWrongCodes
          ? "This approval request was automatically denied after 5 incorrect verification codes."
          : `This request didn’t change access for ${bot.name}.`}{" "}
        Ask {bot.name} to start a new request in OpenBot.
      </Terminal>
    );
  if (
    expired &&
    (status === "pending" ||
      (request.kind !== "scope_edit" && status === "approved"))
  )
    return <BotAccessExpired name={bot.name} />;
  if (request.kind === "scope_edit" && !bot.currentScope)
    return (
      <Terminal icon={BanIcon} title="This key is no longer active">
        If {bot.name} still needs access, ask the trail operator for a
        replacement key.
      </Terminal>
    );
  if (status !== "pending" && !approvedScope)
    return <BotAccessExpired name={bot.name} />;
  if (approvedScope && request.kind === "invite")
    return (
      <InviteApproved
        request={request}
        ownerName={ownerName}
        scope={approvedScope}
        invite={props.invite}
        inviteStatus={props.inviteStatus}
        onRetryInvite={props.onRetryInvite}
        now={now}
      />
    );
  if (approvedScope)
    return (
      <Approved
        request={request}
        ownerName={ownerName}
        scope={approvedScope}
        invite={props.invite}
        now={now}
      />
    );
  return <Form key={request.id} {...props} minutes={minutes} />;
}
