// ends before punctuation that closes the sentence around it, and keeps parentheses that pair
const url =
  /(https?:\/\/(?:\([^\s()<>"`]*\)|[^\s()<>"`])*(?:\([^\s()<>"`]*\)|[^\s()<>"`'.,;:!?\]}*]))/i;

/** Plain text with its http(s) addresses as links; everything else, markdown included, stays as typed. */
export function LinkedText({ children }: { children: string }) {
  // splitting on a captured pattern puts each address at an odd index
  return children.split(url).map((part, index) =>
    index % 2 === 0 ? (
      part
    ) : (
      <a
        // biome-ignore lint/suspicious/noArrayIndexKey: the same address can appear twice, and parts never reorder
        key={index}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium underline underline-offset-3"
      >
        {part}
      </a>
    ),
  );
}
