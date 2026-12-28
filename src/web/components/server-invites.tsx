import { AlertDialog } from "@base-ui/react/alert-dialog";
import { ServerIcon } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { ServerMark } from "@/components/bot-access";
import { BotAvatar, modes, peers } from "@/components/bot-access-messaging";
import { accessLabel } from "@/components/bot-access-scope";
import { EmptyState, ErrorState, ListSkeleton } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api";
import type {
  ServerInviteView as Invite,
  BotAccessScopeView as Scope,
} from "@/lib/api-types";
import type { Loadable } from "@/lib/loadable";
import {
  daysUntil,
  endOfLocalDay,
  formatDay,
  formatFullDay,
  localYmd,
} from "@/lib/time";
import { useMinuteClock } from "@/lib/use-minute-clock";
import { cn } from "@/lib/utils";

type Bot = Invite["bots"][number];

/** `expiresAt` only when the owner picked a new day; absent leaves the expiry as it is. */
export type InviteUpdate = { expiresAt?: string; maxBots: number | null };

export type ServerInvitesViewProps = {
  status: Loadable<unknown>["status"];
  invites: Invite[];
  /** The People pages' tabs, above the list. */
  tabs?: ReactNode;
  onRetry: () => void;
  /** Each write resolves once the list shows its answer, and rejects with what went wrong. */
  onUpdate: (id: string, update: InviteUpdate) => Promise<unknown>;
  onRevoke: (id: string) => Promise<unknown>;
  /** Revokes every key the invite gave, then the invite itself when `alsoInvite`. */
  onRevokeKeys: (id: string, alsoInvite: boolean) => Promise<unknown>;
  onRevokeKey: (id: string, keyPrefix: string) => Promise<unknown>;
};

const names = new Intl.ListFormat("en-US", {
  style: "long",
  type: "conjunction",
});

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

// trail's own message for a refusal or no answer (status 0); a 5xx says only "internal server error"
const failure = (cause: unknown) =>
  cause instanceof ApiError && cause.status < 500
    ? cause.message
    : "Something went wrong on our side. Try again.";

/**
 * The ceiling: what it reaches (a scoped one reads "Scoped" then its products and
 * projects), then what a bot may do and how it may message, a line each.
 */
function ceilingLines(ceiling: Scope): { reach: ReactNode; detail: ReactNode } {
  const { mode } = ceiling.messaging;
  const messaging =
    mode === "off" ? (
      "No messaging"
    ) : (
      <>
        Messaging <span className="ml-1 text-foreground">{modes[mode]}</span>
        {ceiling.messaging.peers === "all" && (
          <>
            {" "}
            <span className="ml-1">{peers.all}</span>
          </>
        )}
      </>
    );
  if (ceiling.inboxOnly) return { reach: "Inbox only", detail: messaging };
  const reach = [
    ...(ceiling.products ?? ["All products"]),
    ...(ceiling.projects ?? ["All projects"]),
  ];
  return {
    reach:
      accessLabel(ceiling) === "Scoped" ? (
        <>
          Scoped{" "}
          <span className="ml-1 font-mono text-xs">{reach.join(", ")}</span>
        </>
      ) : (
        accessLabel(ceiling)
      ),
    detail: (
      <>
        <span className="font-mono">
          {ceiling.actions?.join(", ") ?? "All actions"}
        </span>{" "}
        <span className="block">{messaging}</span>
      </>
    ),
  };
}

/** A bot's own scope on its row: what it reaches, then (muted) what it may do. */
function scopeLine(scope: Scope): { reach: string; actions: string | null } {
  if (scope.inboxOnly) return { reach: "Inbox only", actions: null };
  if (accessLabel(scope) === "All access")
    return { reach: "All access", actions: null };
  return {
    reach: [
      ...(scope.products ?? ["All products"]),
      ...(scope.projects ?? []),
    ].join(", "),
    actions: scope.actions?.join(", ") ?? "All actions",
  };
}

function ScopeLine({ scope, className }: { scope: Scope; className?: string }) {
  const { reach, actions } = scopeLine(scope);
  return (
    <p className={cn("flex min-w-0 gap-3 font-mono text-xs", className)}>
      {reach && <span className="truncate">{reach}</span>}
      {actions && (
        <span className="truncate text-muted-foreground">{actions}</span>
      )}
    </p>
  );
}

const stateText = {
  active: { label: "Active", className: "text-success" },
  full: { label: "Full", className: "text-warning" },
  expired: { label: "Expired", className: "text-muted-foreground" },
  revoked: { label: "Revoked", className: "text-destructive" },
} satisfies Record<Invite["state"], { label: string; className: string }>;

function Fact({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  );
}

function CeilingFact({
  ceiling,
  className,
}: {
  ceiling: Scope;
  className: string;
}) {
  const { reach, detail } = ceilingLines(ceiling);
  return (
    <Fact label="Ceiling" className={className}>
      <p>{reach}</p>
      <p className="text-xs text-muted-foreground">{detail}</p>
    </Fact>
  );
}

function TokenFact({
  prefix,
  className,
}: {
  prefix: string;
  className: string;
}) {
  return (
    <Fact label="Token" className={className}>
      <p className="font-mono text-xs">trail_inv_{prefix}</p>
    </Fact>
  );
}

function Facts({ invite, now }: { invite: Invite; now: Date }) {
  const expires = new Date(invite.expiresAt);
  const lapsed = expires.getTime() <= now.getTime();
  const lasted = Math.max(
    1,
    Math.round((expires.getTime() - Date.parse(invite.createdAt)) / 86_400_000),
  );
  const left = daysUntil(localYmd(expires), now);
  return (
    <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 lg:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))] lg:gap-x-6">
      <CeilingFact
        ceiling={invite.ceiling}
        className="col-span-2 lg:col-span-1"
      />
      <Fact label="Bots">
        <p>
          {invite.maxBots === null
            ? invite.joinedCount
            : `${invite.joinedCount} of ${invite.maxBots}`}
        </p>
        {invite.maxBots === null && (
          <p className="text-xs text-muted-foreground">No limit</p>
        )}
      </Fact>
      <Fact label="Expires">
        {lapsed ? (
          <>
            <p>Expired {formatDay(expires, now)}</p>
            <p className="text-xs text-muted-foreground">
              after {plural(lasted, "day", "days")}
            </p>
          </>
        ) : (
          <>
            <p>{formatFullDay(expires)}</p>
            <p className="text-xs text-muted-foreground">
              {left <= 0 ? "today" : `in ${plural(left, "day", "days")}`}
            </p>
          </>
        )}
      </Fact>
      <TokenFact
        prefix={invite.tokenPrefix}
        className="col-span-2 lg:col-span-1"
      />
    </dl>
  );
}

/** A 422 from the server names the field it rejects; anything else is the form's. */
function fieldOf(cause: unknown): "maxBots" | "expiresAt" | null {
  if (!(cause instanceof ApiError) || cause.status !== 422) return null;
  return cause.message.startsWith("maxBots") ? "maxBots" : "expiresAt";
}

/**
 * The invite's facts with Bots and Expires opened into fields. From xl it keeps the four columns of
 * `Facts`; at lg those are too narrow for a date, so Ceiling and Token stack beside the fields.
 */
function EditPanel({
  invite,
  now,
  onSave,
  onClose,
}: {
  invite: Invite;
  now: Date;
  onSave: (update: InviteUpdate) => Promise<unknown>;
  onClose: () => void;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const [maxBots, setMaxBots] = useState(String(invite.maxBots ?? ""));
  const [date, setDate] = useState(localYmd(new Date(invite.expiresAt)));
  const [errors, setErrors] = useState<{
    maxBots?: string;
    expiresAt?: string;
    form?: string;
  }>({});
  const [saving, setSaving] = useState(false);
  const today = localYmd(now);
  const latest = new Date(now);
  latest.setDate(latest.getDate() + 365);
  const last = localYmd(latest);
  useEffect(() => first.current?.focus(), []);
  useEffect(() => {
    if (errors.maxBots || errors.expiresAt)
      form.current
        ?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?.focus();
  }, [errors]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    // an untouched date keeps the expiry the server holds, even one past the picker's range
    const dateChanged = date !== localYmd(new Date(invite.expiresAt));
    const problems = {
      maxBots:
        maxBots !== "" && !(/^\d+$/.test(maxBots) && +maxBots >= 1)
          ? "Enter a whole number of at least 1, or leave it empty."
          : undefined,
      expiresAt: !dateChanged
        ? undefined
        : !/^\d{4}-\d{2}-\d{2}$/.test(date)
          ? "Pick a date."
          : date < today || date > last
            ? "Pick a date from today to a year from now."
            : undefined,
    };
    setErrors(problems);
    if (problems.maxBots || problems.expiresAt) return;
    setSaving(true);
    try {
      await onSave({
        maxBots: maxBots === "" ? null : Number(maxBots),
        ...(dateChanged && { expiresAt: endOfLocalDay(date) }),
      });
      // canceled while saving: closing again would take focus, or shut an edit opened since
      if (form.current) onClose();
    } catch (cause) {
      const field = fieldOf(cause);
      setErrors(field ? { [field]: failure(cause) } : { form: failure(cause) });
      setSaving(false);
    }
  }

  const input = "md:text-base lg:h-9 lg:text-sm";
  return (
    <form
      ref={form}
      aria-label={`Edit ${invite.name}`}
      // submit checks the fields itself; the date's min would refuse an untouched past expiry
      noValidate
      className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_repeat(2,minmax(0,1.5fr))] lg:grid-rows-[auto_1fr] lg:gap-x-6 lg:gap-y-3 xl:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onClose();
      }}
    >
      <dl className="mb-2 grid gap-x-4 gap-y-3 sm:col-span-full sm:grid-cols-subgrid lg:col-start-1 lg:col-end-2 lg:row-span-2 lg:row-start-1 lg:mb-0 lg:grid-cols-1 lg:content-start xl:contents">
        <CeilingFact
          ceiling={invite.ceiling}
          className="xl:col-start-1 xl:row-span-2 xl:row-start-1"
        />
        <TokenFact
          prefix={invite.tokenPrefix}
          className="xl:col-start-4 xl:row-start-1"
        />
      </dl>
      <div className="min-w-0">
        <label htmlFor={`${id}-max`} className="font-medium">
          Max bots
        </label>
        <p
          id={`${id}-max-hint`}
          className="mb-1.5 text-xs text-muted-foreground xl:whitespace-nowrap"
        >
          {invite.joinedCount} joined. Empty for no limit.
        </p>
        <Input
          ref={first}
          id={`${id}-max`}
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          value={maxBots}
          className={input}
          onChange={(e) => setMaxBots(e.currentTarget.value)}
          aria-invalid={!!errors.maxBots}
          aria-describedby={`${id}-max-hint ${id}-max-error`}
        />
        <p
          role="alert"
          id={`${id}-max-error`}
          className="text-xs text-destructive not-empty:mt-1.5"
        >
          {errors.maxBots}
        </p>
      </div>
      <div className="min-w-0">
        <label htmlFor={`${id}-date`} className="font-medium">
          Expires on
        </label>
        <p
          id={`${id}-date-hint`}
          className="mb-1.5 text-xs text-muted-foreground xl:whitespace-nowrap"
        >
          Up to a year from today
        </p>
        <Input
          id={`${id}-date`}
          type="date"
          min={today}
          max={last}
          value={date}
          className={input}
          onChange={(e) => setDate(e.currentTarget.value)}
          aria-invalid={!!errors.expiresAt}
          aria-describedby={`${id}-date-hint ${id}-date-error`}
        />
        <p
          role="alert"
          id={`${id}-date-error`}
          className="text-xs text-destructive not-empty:mt-1.5"
        >
          {errors.expiresAt}
        </p>
      </div>
      <div className="col-span-full flex flex-wrap items-center gap-x-3 gap-y-1.5 lg:col-start-2 lg:row-start-2 lg:self-start">
        <div className="flex gap-2 max-lg:basis-full">
          <Button
            type="submit"
            size="sm"
            aria-disabled={saving || undefined}
            aria-busy={saving || undefined}
            aria-describedby={`${id}-status`}
            className="max-lg:flex-1"
          >
            {saving ? "Saving…" : "Save"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-lg:flex-1"
            onClick={onClose}
          >
            Cancel
          </Button>
        </div>
        <p
          role="status"
          id={`${id}-status`}
          className="text-xs text-destructive empty:absolute"
        >
          {errors.form}
        </p>
      </div>
    </form>
  );
}

/**
 * A destructive confirmation: an alertdialog that opens with focus on Cancel, centred from lg and a
 * bottom sheet below. It stays open with the error when the write fails.
 */
function Confirm({
  open,
  onOpenChange,
  title,
  description,
  action,
  pendingAction,
  onConfirm,
  successFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  action: string;
  pendingAction: string;
  onConfirm: () => Promise<unknown>;
  /** Where focus lands after a success, which unmounts the button that opened the dialog. */
  successFocus: RefObject<HTMLElement | null>;
  children?: ReactNode;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const succeeded = useRef(false);
  const statusId = useId();
  const dismiss = () => {
    if (pending) return;
    setError(null);
    succeeded.current = false;
    onOpenChange(false);
  };
  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) dismiss();
      }}
    >
      <DialogContent
        initialFocus={cancel as RefObject<HTMLElement | null>}
        // read at close; after a success the opener is usually gone already, so focus goes to successFocus, and a dismiss (true) returns it to the opener
        finalFocus={() => (succeeded.current ? successFocus.current : true)}
        showCloseButton={false}
        className="gap-3 max-sm:top-auto max-sm:bottom-0 max-sm:max-w-none max-sm:translate-none max-sm:left-0 max-sm:rounded-b-none lg:max-w-md"
      >
        <DialogTitle className="leading-snug">{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        {children}
        <p
          role="status"
          id={statusId}
          className="text-xs text-destructive empty:absolute"
        >
          {error}
        </p>
        <DialogFooter className="mt-1">
          <Button ref={cancel} variant="outline" onClick={dismiss}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            aria-disabled={pending || undefined}
            aria-busy={pending || undefined}
            aria-describedby={statusId}
            onClick={async () => {
              if (pending) return;
              setPending(true);
              setError(null);
              try {
                await onConfirm();
                succeeded.current = true;
                onOpenChange(false);
              } catch (cause) {
                setError(failure(cause));
              } finally {
                setPending(false);
              }
            }}
          >
            {pending ? pendingAction : action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </AlertDialog.Root>
  );
}

/** Each bot once, by name: a bot with a replaced key has a row per key. */
const botNames = (bots: Bot[]) => [...new Set(bots.map((b) => b.name))];

function BotRow({
  bot,
  now,
  sharesName,
  onRevoke,
}: {
  bot: Bot;
  now: Date;
  /** Another live key of this bot is listed too, so its button names the key. */
  sharesName: boolean;
  onRevoke: () => Promise<unknown>;
}) {
  const [error, setError] = useState<string | null>(null);
  // takes focus on Revoke: the row swaps the button for the revoked line before trail answers
  const row = useRef<HTMLLIElement>(null);
  const joined = formatDay(new Date(bot.joinedAt), now);
  const key = `trail_${bot.keyPrefix}`;
  const revoked = bot.revokedAt !== null;
  // from lg: name, scope, key, joined, action in 170/1fr/120/48/112 columns.
  // below lg: the avatar beside three stacked lines (name, scope, key and joined), the action at the right.
  return (
    <li
      ref={row}
      tabIndex={-1}
      className="grid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 py-2.5 lg:min-h-12 lg:grid-cols-[--spacing(42.5)_minmax(0,1fr)_--spacing(30)_--spacing(12)_--spacing(28)] lg:gap-x-4 lg:py-1.5"
    >
      <div className="flex min-w-0 items-center gap-2 max-lg:contents">
        <span className="flex max-lg:col-start-1 max-lg:row-span-3 max-lg:row-start-1 max-lg:self-start">
          <BotAvatar name={bot.name} photoUrl={bot.photoUrl} />
        </span>
        <p className="min-w-0 truncate max-lg:col-start-2 max-lg:row-start-1">
          <span
            className={cn("font-medium", revoked && "text-muted-foreground")}
          >
            {bot.name}
          </span>
          {bot.title && (
            <span className="text-xs text-muted-foreground"> {bot.title}</span>
          )}
        </p>
      </div>
      <ScopeLine
        scope={bot.scope}
        className={cn(
          "max-lg:col-start-2 max-lg:row-start-2",
          revoked && "text-muted-foreground",
        )}
      />
      <p className="truncate font-mono text-xs text-muted-foreground max-lg:hidden">
        {key}
      </p>
      <p className="text-xs whitespace-nowrap text-muted-foreground max-lg:hidden">
        {joined}
      </p>
      <p className="col-start-2 row-start-3 truncate text-xs text-muted-foreground lg:hidden">
        <span className="font-mono">{key}</span>{" "}
        <span className="ml-1">Joined {joined}</span>
      </p>
      <div className="flex items-center justify-end max-lg:col-start-3 max-lg:row-span-3 max-lg:row-start-1 max-lg:self-stretch">
        {bot.revokedAt ? (
          <p className="text-xs font-medium whitespace-nowrap text-destructive max-lg:self-start">
            Revoked {formatDay(new Date(bot.revokedAt), now)}
          </p>
        ) : (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Revoke key ${sharesName ? `${key} ` : ""}for ${bot.name}`}
            onClick={async () => {
              setError(null);
              row.current?.focus({ preventScroll: true });
              try {
                await onRevoke();
              } catch (cause) {
                setError(`Key not revoked. ${failure(cause)}`);
              }
            }}
          >
            <span className="lg:hidden">Revoke</span>
            <span className="max-lg:hidden">Revoke key</span>
          </Button>
        )}
      </div>
      <p
        role="status"
        className="col-span-full text-xs text-destructive empty:absolute"
      >
        {error}
      </p>
    </li>
  );
}

function InviteCard({
  invite,
  now,
  props,
}: {
  invite: Invite;
  now: Date;
  props: ServerInvitesViewProps;
}) {
  const heading = useId();
  const [editing, setEditing] = useState(false);
  const [dialog, setDialog] = useState<"revoke" | "keys" | null>(null);
  const [alsoInvite, setAlsoInvite] = useState(true);
  // the keys dialog reads the invite as it was when opened: its own writes refresh the list mid-run
  const [keysTarget, setKeysTarget] = useState(invite);
  const editRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const live = invite.bots.filter((b) => b.revokedAt === null);
  const state = stateText[invite.state];
  const canRevoke = invite.state === "active" || invite.state === "full";
  const canEdit = canRevoke || invite.state === "expired";
  const liveNames = botNames(live);
  const targetLive = keysTarget.bots.filter((b) => b.revokedAt === null);
  const targetNames = botNames(targetLive);
  // a bot with a live key loses it now: its older revoked keys are no news
  const targetRevoked = botNames(
    keysTarget.bots.filter((b) => b.revokedAt !== null),
  ).filter((name) => !targetNames.includes(name));
  const keys = plural(targetLive.length, "key", "keys");
  return (
    <section
      aria-labelledby={heading}
      className="rounded-xl border p-3.5 wrap-anywhere max-lg:mx-4 lg:p-5"
    >
      <header className="flex flex-wrap items-center gap-3">
        <ServerMark small />
        <div className="min-w-0 flex-1">
          <h3
            id={heading}
            ref={headingRef}
            tabIndex={-1}
            className="font-medium outline-none"
          >
            {invite.name}
          </h3>
          <p className={cn("text-xs", state.className)}>{state.label}</p>
        </div>
        {!editing && canEdit && (
          <div className="flex gap-2 max-lg:basis-full">
            <Button
              ref={editRef}
              variant="outline"
              size="sm"
              className="max-lg:flex-1"
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
            {canRevoke && (
              <Button
                variant="outline"
                size="sm"
                className="text-destructive max-lg:flex-1"
                onClick={() => setDialog("revoke")}
              >
                Revoke invite
              </Button>
            )}
          </div>
        )}
      </header>
      {editing ? (
        <EditPanel
          invite={invite}
          now={now}
          onSave={(update) => props.onUpdate(invite.id, update)}
          onClose={() => {
            // the panel takes the focused control with it, and Edit must be back before it can take focus
            flushSync(() => setEditing(false));
            editRef.current?.focus();
          }}
        />
      ) : (
        <Facts invite={invite} now={now} />
      )}
      <div className="mt-6">
        <div className="flex min-h-8 items-center justify-between gap-3">
          <h4 className="text-xs font-medium text-muted-foreground">
            Joined through this invite
          </h4>
          {live.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive"
              onClick={() => {
                setKeysTarget(invite);
                setAlsoInvite(invite.state !== "revoked");
                setDialog("keys");
              }}
            >
              Revoke all keys
            </Button>
          )}
        </div>
        {invite.bots.length ? (
          <ul>
            {invite.bots.map((bot) => (
              <BotRow
                key={bot.keyPrefix}
                bot={bot}
                now={now}
                sharesName={
                  live.filter((b) => b.actorId === bot.actorId).length > 1
                }
                onRevoke={() => props.onRevokeKey(invite.id, bot.keyPrefix)}
              />
            ))}
          </ul>
        ) : (
          <p className="py-2 text-xs text-muted-foreground">
            No bots joined through this invite.
          </p>
        )}
      </div>
      <Confirm
        open={dialog === "revoke"}
        onOpenChange={(open) => setDialog(open ? "revoke" : null)}
        title={`Revoke the ${invite.name} invite?`}
        description={
          <>
            No new bots can join with it, and permission changes inside its
            ceiling stop being approved on their own.
            {live.length > 0 &&
              ` ${names.format(liveNames)} ${liveNames.length > 1 ? "keep their keys" : live.length === 1 ? "keeps its key" : "keeps its keys"}.`}
          </>
        }
        action="Revoke invite"
        pendingAction="Revoking…"
        onConfirm={() => props.onRevoke(invite.id)}
        successFocus={headingRef}
      />
      <Confirm
        open={dialog === "keys"}
        onOpenChange={(open) => setDialog(open ? "keys" : null)}
        title={`Revoke ${keys} from ${invite.name}?`}
        description={
          <>
            {names.format(targetNames)}{" "}
            {targetNames.length === 1 ? "loses" : "lose"} access right away.
            {targetRevoked.length > 0 &&
              (targetRevoked.length === 1
                ? ` ${targetRevoked[0]}’s key is already revoked.`
                : ` Keys for ${names.format(targetRevoked)} are already revoked.`)}
          </>
        }
        action={`Revoke ${keys}`}
        pendingAction="Revoking…"
        successFocus={headingRef}
        onConfirm={() =>
          props.onRevokeKeys(
            invite.id,
            alsoInvite && invite.state !== "revoked",
          )
        }
      >
        {keysTarget.state !== "revoked" && (
          // biome-ignore lint/a11y/noLabelWithoutControl: the Checkbox inside is the control
          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3">
            <Checkbox
              className="mt-0.5"
              checked={alsoInvite}
              onCheckedChange={(next) => setAlsoInvite(next)}
            />
            <span>
              <span className="block font-medium">Also revoke the invite</span>
              <span className="block text-xs text-muted-foreground">
                No new bots can join with it.
              </span>
            </span>
          </label>
        )}
      </Confirm>
    </section>
  );
}

/** The owner's server invites: each with its ceiling, limit, expiry and the bots that joined. */
export function ServerInvitesView(props: ServerInvitesViewProps) {
  const now = useMinuteClock(undefined);
  return (
    <div className="w-full pt-3 lg:px-6 lg:py-6">
      <div className="mx-auto flex max-w-220 flex-col gap-6">
        {props.tabs}
        {props.status === "loading" && (
          <ListSkeleton className="px-4 lg:px-0" />
        )}
        {props.status === "error" && (
          <ErrorState
            title="Couldn't load server invites"
            description="Check your connection, then try again."
            onRetry={props.onRetry}
          />
        )}
        {props.status === "ready" &&
          (props.invites.length ? (
            <div className="flex flex-col gap-4">
              {props.invites.map((invite) => (
                <InviteCard
                  key={invite.id}
                  invite={invite}
                  now={now}
                  props={props}
                />
              ))}
            </div>
          ) : (
            <EmptyState
              icon={ServerIcon}
              title="No server invites yet"
              description="When a bot on one of your servers asks for an invite, you approve it with a code. Bots that join with it show up here."
            />
          ))}
      </div>
    </div>
  );
}
