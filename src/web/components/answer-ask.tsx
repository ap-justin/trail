import {
  type FormEvent,
  type Ref,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
} from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  type Answer,
  type Answers,
  outcomeOf,
  type SettledAnswer,
} from "@/lib/use-answer-ask";
import { cn } from "@/lib/utils";

/** Whether the control that had focus left the page, taking focus with it. */
export const focusIsLost = () =>
  document.activeElement === null || document.activeElement === document.body;

/**
 * The controls that answer an ask: its choices, then Answer, which opens a text box in
 * place. Only for the person the item waits on. The ask keeps its box, and what was typed
 * in it, when an answer fails.
 */
export function AnswerAsk({
  item,
  askId,
  answers,
  className,
}: {
  item: { key: string; waitingSince: string; choices: string[] | null };
  /** The element that says the ask, which describes the group. */
  askId: string;
  answers: Answers;
  className?: string;
}) {
  const draft = answers.drafts.get(item.key);
  const open = draft?.open ?? false;
  const body = draft?.body ?? "";
  const groupRef = useRef<HTMLFieldSetElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const formId = useId();
  const fieldId = useId();
  const errorId = useId();

  const outcome = outcomeOf(answers, item);
  const pending = outcome?.pending ?? false;
  const error = outcome?.error ?? null;
  const sentAnswer = outcome?.vars.answer;
  const sentChoice =
    sentAnswer && "choice" in sentAnswer ? sentAnswer.choice : null;
  const errorAtField = error !== null && sentChoice === null && open;
  const empty = body.trim() === "";
  const choices = item.choices ?? [];

  const send = (answer: Answer, waitingSince = item.waitingSince) =>
    answers.send({ key: item.key, waitingSince, answer });

  const toggle = () => {
    if (pending) return;
    // focus moves on the press alone, never when a row comes back with its box open
    flushSync(() => answers.onDraft(item, { open: !open }));
    fieldRef.current?.focus();
  };

  // the field a failed answer came from takes focus; a pressed choice keeps it, unless the
  // ask changed and the choice is gone
  const refocus = useEffectEvent(() => {
    const lost = focusIsLost();
    if (!lost && !groupRef.current?.contains(document.activeElement)) return;
    if (errorAtField) fieldRef.current?.focus();
    else if (lost) groupRef.current?.focus();
  });
  useEffect(() => {
    if (error) refocus();
  }, [error]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (empty) fieldRef.current?.focus();
    else send({ body: body.trim() }, draft?.waitingSince ?? undefined);
  };

  const message = error && (
    <p id={errorId} role="alert" className="text-xs text-destructive">
      {error.message}
    </p>
  );

  return (
    <fieldset
      ref={groupRef}
      tabIndex={-1}
      aria-label={`Answer ${item.key}`}
      aria-describedby={askId}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        className,
      )}
    >
      <div className="flex flex-wrap gap-1.5">
        {choices.map((choice) => {
          const sending = pending && choice === sentChoice;
          return (
            <Button
              key={choice}
              variant="outline"
              size="sm"
              // the pressed one keeps its ink while the rest grey out
              aria-busy={sending || undefined}
              aria-disabled={(pending && !sending) || undefined}
              onClick={() => send({ choice })}
              className="h-auto min-h-11 max-w-full shrink py-1 text-left wrap-anywhere whitespace-normal lg:h-auto lg:min-h-7"
            >
              {choice}
            </Button>
          );
        })}
        <Button
          variant={choices.length > 0 ? "ghost" : "outline"}
          size="sm"
          aria-label={`Answer ${item.key}`}
          aria-expanded={open}
          aria-controls={open ? formId : undefined}
          aria-disabled={pending || undefined}
          onClick={toggle}
        >
          Answer
        </Button>
      </div>
      {!errorAtField && message}
      {open && (
        <form
          id={formId}
          onSubmit={submit}
          className="flex flex-col items-start gap-2"
        >
          <label htmlFor={fieldId} className="sr-only">
            Your answer to {item.key}
          </label>
          <Textarea
            ref={fieldRef}
            id={fieldId}
            value={body}
            readOnly={pending}
            onChange={(event) =>
              answers.onDraft(item, { body: event.currentTarget.value })
            }
            aria-describedby={errorAtField ? errorId : undefined}
            aria-invalid={errorAtField || undefined}
            className="min-h-16 resize-none bg-background text-sm"
          />
          {errorAtField && message}
          <Button
            type="submit"
            size="sm"
            aria-disabled={empty || pending || undefined}
            aria-busy={(pending && sentChoice === null) || undefined}
          >
            {pending && sentChoice === null ? "Sending…" : "Send"}
          </Button>
        </form>
      )}
    </fieldset>
  );
}

/**
 * What became of answers whose ask has left the page: which one posted, or that the item
 * stopped waiting first, with the words that were typed. Mounted, empty, before there is
 * anything to say, so a screen reader hears it.
 */
export function AnswerNotice({
  notices,
  ref,
  className,
}: {
  /** Empty while there is nothing to say. */
  notices: SettledAnswer[];
  ref: Ref<HTMLDivElement>;
  /** Applied only while it says something. */
  className?: string;
}) {
  return (
    <div
      ref={ref}
      role="status"
      tabIndex={-1}
      className={cn(
        "-mx-1 flex flex-col gap-2 rounded-md px-1 text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        notices.length > 0 && className,
      )}
    >
      {notices.map(({ sent: { key, answer }, result }) =>
        result === "posted" ? (
          <p key={key} className="wrap-anywhere">
            Answered {key}
            {"choice" in answer && `: ${answer.choice}`}
          </p>
        ) : (
          <div key={key}>
            <p>
              {key} is no longer waiting on you.
              {result === "refused" && " Your answer wasn't posted."}
            </p>
            {"body" in answer && (
              <p className="mt-1 wrap-anywhere whitespace-pre-wrap text-foreground">
                You wrote: {answer.body}
              </p>
            )}
          </div>
        ),
      )}
    </div>
  );
}
