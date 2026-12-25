import type {
  WebItemView,
  WebMentionsView,
  WebPostedCommentView,
} from "@/lib/api-types";

const joined = <T>(shown: T[], posted: T[], idOf: (one: T) => string): T[] => {
  const had = new Set(shown.map(idOf));
  return [...shown, ...posted.filter((one) => !had.has(idOf(one)))];
};

const joinedMentions = (
  shown: WebMentionsView,
  posted: WebMentionsView,
): WebMentionsView => ({
  bots: joined(shown.bots, posted.bots, (bot) => bot.name),
  items: joined(shown.items, posted.items, (item) => item.ref),
});

/** The item with a comment just posted at the end of its timeline, once, and what it names. */
export function withPosted(
  item: WebItemView,
  { mentions, ...entry }: WebPostedCommentView,
): WebItemView {
  return {
    ...item,
    timeline: joined(item.timeline, [entry], (e) => e.id),
    mentions: joinedMentions(item.mentions, mentions),
  };
}
