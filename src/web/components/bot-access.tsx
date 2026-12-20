import {
  BanIcon,
  CircleCheckIcon,
  ClockIcon,
  KeyRoundIcon,
  LockIcon,
  type LucideIcon,
  MinusIcon,
  PlusIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { AppLink } from "@/components/app-link";
import {
  BotAvatar,
  explicitIds,
  MessagingEditor,
  messagingRows,
  messagingSummary,
} from "@/components/bot-access-messaging";
import {
  accessLabel,
  finalSelection,
  levelOf,
  type Selection,
  TrackerEditor,
} from "@/components/bot-access-scope";
import { EmptyState } from "@/components/states";
import { KeyPill } from "@/components/text";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  BotAccessApproveRequest,
  BotAccessOwnerRequestView as RequestView,
  BotAccessScopeView as Scope,
} from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { formatRelative } from "@/lib/time";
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
};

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
          "min-h-[75dvh] wrap-anywhere [&_[data-slot=empty-title]]:text-base [&_[data-slot=empty-description]]:text-sm",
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

function Approved({
  request,
  ownerName,
  scope,
  now,
}: {
  request: RequestView;
  ownerName: string;
  scope: Scope;
  now: Date;
}) {
  const { bot, decidedAt } = request;
  const name = request.approvedName ?? bot.name;
  const signup = request.kind === "signup";
  const claimed = request.status === "claimed";
  return (
    <article className="mx-auto grid w-full max-w-140 gap-4 px-4 py-4 wrap-anywhere lg:px-6 lg:py-12">
      <header className="flex gap-3">
        <BotAvatar name={name} large />
        <div>
          <h2
            tabIndex={-1}
            ref={focusResult}
            className="scroll-mt-16 text-lg font-semibold lg:text-xl"
          >
            <CircleCheckIcon
              aria-hidden="true"
              className="mr-2 inline size-4.5 text-success"
            />
            {signup ? "Access approved for" : "Permissions updated for"} {name}
          </h2>
          <p className="text-xs text-muted-foreground">
            Approved by {ownerName}
            {decidedAt && ` · ${formatRelative(decidedAt, now)}`}
          </p>
        </div>
      </header>
      <dl className="grid grid-cols-[--spacing(24)_minmax(0,1fr)] gap-y-2.5 rounded-xl border p-3.5 lg:grid-cols-[--spacing(30)_minmax(0,1fr)] lg:gap-y-3 lg:px-5 lg:py-4">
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
        <Details label="Access level">{accessLabel(scope)}</Details>
        {!scope.inboxOnly && (
          <>
            <Details label="Products">
              {scope.products === null
                ? "All products"
                : scope.products.length
                  ? scope.products.map((key) => (
                      <div key={key}>
                        {
                          request.availableProducts.find((p) => p.key === key)
                            ?.name
                        }{" "}
                        <KeyPill>{key}</KeyPill>
                      </div>
                    ))
                  : "None"}
            </Details>
            <Details label="Projects">
              {scope.projects === null
                ? "All projects"
                : scope.projects.length
                  ? scope.projects.map((slug) => (
                      <div key={slug}>
                        {
                          request.availableProjects.find((p) => p.slug === slug)
                            ?.name
                        }{" "}
                        <span className="font-mono text-xs text-muted-foreground">
                          {slug}
                        </span>
                      </div>
                    ))
                  : "None"}
            </Details>
            <Details label="Actions">
              <span className="font-mono text-xs">
                {scope.actions?.join(", ") ?? "All actions"}
              </span>
            </Details>
          </>
        )}
        <Details label="Messaging">{messagingSummary(request, scope)}</Details>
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
      </dl>
      <InboxNote request={request} name={name} />
      <div className="mt-1 flex gap-2 max-lg:flex-col lg:mt-2">
        <AppLink href={paths.feed} className={buttonVariants({ size: "lg" })}>
          Go to feed
        </AppLink>
        <AppLink
          href={paths.messages}
          className={buttonVariants({ variant: "outline", size: "lg" })}
        >
          Open messages
        </AppLink>
      </div>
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
  const kind = signup ? "New bot signup" : "Permission change";
  const [name, setName] = useState(bot.name);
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
    <div className="mx-auto grid w-full max-w-268 gap-x-12 px-4 pt-4 pb-10 wrap-anywhere lg:grid-cols-[minmax(0,1fr)_--spacing(70)] lg:px-8 lg:pt-7">
      <form
        ref={form}
        className={cn(
          "grid min-w-0 grid-cols-1 gap-6",
          signup ? "lg:gap-7" : "lg:gap-6.5",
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
          });
        }}
      >
        <div>
          <header className="flex items-start gap-3">
            <BotAvatar name={bot.name} large />
            <div>
              <h2 className="text-lg leading-tight font-semibold lg:text-xl">
                {signup ? "Approve" : "Update permissions for"} {bot.name}
              </h2>
              <p className="mt-1 text-xs text-muted-foreground lg:text-sm">
                {bot.title}
                {bot.title && detail && " · "}
                <span className="font-mono text-xs">{detail}</span>
              </p>
            </div>
          </header>
          <div className="mt-3 rounded-xl bg-muted px-3 py-2.5 text-xs text-muted-foreground lg:hidden">
            <div className="flex justify-between gap-2">
              <span>{kind}</span>
              <span>Expires {expiry}</span>
            </div>
            {!signup && bot.label && (
              <p className="mt-1 font-mono">{bot.label}</p>
            )}
            {signup && (
              <p className="mt-1.5">
                Messaging requested · {messagingSummary(request, original)}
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
          <InboxNote mobile request={request} name={bot.name} />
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
              {signup
                ? pending === "approve"
                  ? "Approving…"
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
        <h3 className="mb-3 font-semibold">Request details</h3>
        <dl className="mb-5 grid grid-cols-[--spacing(22)_minmax(0,1fr)] gap-y-2.5 text-xs">
          <Details label="Type">{kind}</Details>
          {!signup && (
            <Details label="Bot">
              <span className="flex items-center gap-1.5">
                <BotAvatar name={bot.name} />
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
          {signup && (
            <Details label="Requested">
              <Summary request={request} scope={original} />
            </Details>
          )}
        </dl>
        <InboxNote request={request} name={bot.name} />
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
      (request.kind === "signup" && status === "approved"))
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
  if (approvedScope)
    return (
      <Approved
        request={request}
        ownerName={ownerName}
        scope={approvedScope}
        now={now}
      />
    );
  return <Form key={request.id} {...props} minutes={minutes} />;
}
