import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import type {
  EntryView,
  WebItemView,
  WebWaitingOnYouView,
} from "@/lib/api-types";
import { keys } from "@/lib/queries";
import { useKeyedAction } from "@/lib/use-action";

/** One of the ask's choices, or the person's own words. */
export type Answer = { choice: string } | { body: string };

/** An answer to the ask `waitingSince` names, so one that changed since is refused. */
export type SentAnswer = { key: string; waitingSince: string; answer: Answer };

export type SettledAnswer = {
  sent: SentAnswer;
  /** `unknown`: no response came back, or a 5xx, to this send or an earlier one, so it may have posted. */
  result: "posted" | "refused" | "unknown";
};

/** The part of an item an answer needs: which ask, on which item. */
export type AskRef = { key: string; waitingSince: string };

/** What a person has under way on one item, kept while its ask is off the page. */
export type Draft = {
  /** Whether the text box is open. */
  open: boolean;
  body: string;
  /** The ask `body` was begun against, or the one a refusal has since shown; null while empty. */
  waitingSince: string | null;
  /** The last answer to fail, the ask on the page when it did, and whether it surely didn't post. */
  failure: { waitingSince: string; refused: boolean } | null;
};

/** What a page hands the asks on it. */
export type Answers = {
  send: (sent: SentAnswer) => void;
  /** Answers in flight or failed, at most one per item. */
  outcomes: { vars: SentAnswer; pending: boolean; error: Error | null }[];
  /** The last one to settle, kept after its ask has left the page. */
  settled: SettledAnswer | null;
  /** By item key. */
  drafts: ReadonlyMap<string, Draft>;
  onDraft: (ask: AskRef, change: Partial<Pick<Draft, "open" | "body">>) => void;
};

const isRefusal = (error: unknown) =>
  error instanceof ApiError && error.status >= 400 && error.status < 500;

const noDraft: Draft = {
  open: false,
  body: "",
  waitingSince: null,
  failure: null,
};

/** The answer to `ask` in flight, or failed beside it; an error about an earlier ask is left out. */
export function outcomeOf(answers: Answers, ask: AskRef) {
  const outcome = answers.outcomes.find((o) => o.vars.key === ask.key);
  const failedAt = answers.drafts.get(ask.key)?.failure?.waitingSince;
  const about = failedAt !== undefined && ask.waitingSince <= failedAt;
  return outcome?.pending || about ? outcome : undefined;
}

/**
 * What to say of answers whose ask has left the page: the last to settle, and text with no
 * ask left to send it to. `askOf` gives when the ask on an item was made, null while the
 * item doesn't wait on the person, undefined while that isn't known. Text never sent is
 * `unknown` too, which says nothing of posting.
 */
export function noticesOf(
  { settled, drafts, outcomes }: Answers,
  askOf: (key: string) => string | null | undefined,
): SettledAnswer[] {
  const left = [...drafts].flatMap(([key, draft]): SettledAnswer[] => {
    const body = draft.body.trim();
    const pending = outcomes.some((o) => o.vars.key === key && o.pending);
    if (body === "" || pending || askOf(key) !== null) return [];
    return [
      {
        sent: { key, waitingSince: draft.waitingSince ?? "", answer: { body } },
        result: draft.failure?.refused ? "refused" : "unknown",
      },
    ];
  });
  if (!settled) return left;
  const { key, waitingSince, answer } = settled.sent;
  const ask = askOf(key);
  const said =
    settled.result === "posted"
      ? ask == null || ask === waitingSince
      : ask === null && "choice" in answer;
  return said && !left.some((notice) => notice.sent.key === key)
    ? [settled, ...left]
    : left;
}

/** The home list without `key`'s row, its product's group gone with the last one. */
function without(
  key: string,
  view: WebWaitingOnYouView | undefined,
): WebWaitingOnYouView | undefined {
  if (!view?.groups.some((g) => g.items.some((item) => item.key === key)))
    return view;
  return {
    total: view.total - 1,
    groups: view.groups
      .map((g) => ({ ...g, items: g.items.filter((i) => i.key !== key) }))
      .filter((g) => g.items.length > 0),
  };
}

const answered = (
  item: WebItemView | undefined,
  entry: EntryView,
): WebItemView | undefined =>
  item && {
    ...item,
    waitingOn: null,
    ask: null,
    choices: null,
    waitingSince: null,
    waitingSetBy: null,
    waitingOnYou: false,
    timeline: item.timeline.some((e) => e.id === entry.id)
      ? item.timeline
      : [...item.timeline, entry],
  };

/**
 * The signed-in person's answers to what waits on them. A posted one leaves the page at once;
 * a refused one re-reads the ask first, so the refusal lands beside the ask as it is now.
 * Text not yet posted is kept here, since a row can leave the page with its box open.
 */
export function useAnswerAsk(): Answers {
  const queryClient = useQueryClient();
  const [settled, setSettled] = useState<SettledAnswer | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  /** Asks, by item key and time, with a send that may have posted: a later refusal can't rule it out. */
  const unsure = useRef(new Set<string>());
  const updateDraft = (key: string, update: (draft: Draft) => Draft) =>
    setDrafts((current) =>
      new Map(current).set(key, update(current.get(key) ?? noDraft)),
    );
  const onDraft: Answers["onDraft"] = ({ key, waitingSince }, change) =>
    updateDraft(key, (current) => {
      const draft = { ...current, ...change };
      return {
        ...draft,
        waitingSince:
          draft.body === "" ? null : (draft.waitingSince ?? waitingSince),
      };
    });
  /** The newest ask on the item that a page has read: the one read off screen may be old. */
  const askNow = (key: string) =>
    [
      queryClient
        .getQueryData<WebWaitingOnYouView>(keys.waitingOnYou)
        ?.groups.flatMap((g) => g.items)
        .find((item) => item.key === key)?.waitingSince,
      queryClient.getQueryData<WebItemView>(keys.issue(key))?.waitingSince,
    ]
      .filter((at) => at != null)
      .sort()
      .at(-1);
  const reread = (key: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: keys.waitingOnYou }),
      queryClient.invalidateQueries({ queryKey: keys.issue(key) }),
    ]);
  const { outcomes, run } = useKeyedAction(
    async (sent: SentAnswer) => {
      try {
        return await api.answer(sent.key, {
          waitingSince: sent.waitingSince,
          ...sent.answer,
        });
      } catch (error) {
        const refused = isRefusal(error);
        const ask = `${sent.key} ${sent.waitingSince}`;
        if (refused) await reread(sent.key);
        else unsure.current.add(ask);
        const unposted = refused && !unsure.current.has(ask);
        const shown = askNow(sent.key);
        setSettled({ sent, result: unposted ? "refused" : "unknown" });
        updateDraft(sent.key, (draft) => ({
          ...draft,
          waitingSince:
            refused && draft.body !== ""
              ? (shown ?? draft.waitingSince)
              : draft.waitingSince,
          failure: {
            waitingSince: shown ?? sent.waitingSince,
            refused: unposted,
          },
        }));
        throw error;
      }
    },
    (sent) => sent.key,
    async (entry, sent) => {
      // a read asked before the answer posted would put the ask back
      await Promise.all([
        queryClient.cancelQueries({ queryKey: keys.waitingOnYou }),
        queryClient.cancelQueries({ queryKey: keys.issue(sent.key) }),
      ]);
      queryClient.setQueryData<WebWaitingOnYouView>(keys.waitingOnYou, (view) =>
        without(sent.key, view),
      );
      queryClient.setQueryData<WebItemView>(keys.issue(sent.key), (item) =>
        answered(item, entry),
      );
      setSettled({ sent, result: "posted" });
      setDrafts((current) => {
        const next = new Map(current);
        next.delete(sent.key);
        return next;
      });
      void reread(sent.key);
    },
  );
  return { send: run, outcomes, settled, drafts, onDraft };
}
