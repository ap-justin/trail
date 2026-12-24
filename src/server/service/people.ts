import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { actor, invite } from "../db/schema.js";

/** A person as the operator's list shows them; it says whether an address is on file and never which. */
export type PersonListing = {
  /** their name in trail, null when it holds an address; before a first sign-in, the invite's GitHub username, or null for an email invite */
  name: string | null;
  emailOnFile: boolean;
  signsInWith: "github" | "email";
  /** their GitHub username, as of the last sign-in or as invited */
  githubLogin: string | null;
  signedIn: boolean;
};

type Person = typeof actor.$inferSelect;

/** A GitHub display name is free text, so one holding an address is not printed. */
const printableName = (name: string) => (/[^\s(]@\S/.test(name) ? null : name);

const listing = (
  person: Person | undefined,
  invited: { username: string | null; email: string | null },
): PersonListing => ({
  name: person ? printableName(person.displayName) : invited.username,
  emailOnFile: (person?.email ?? person?.githubEmail ?? invited.email) !== null,
  signsInWith: invited.email === null ? "github" : "email",
  githubLogin: person?.githubLogin ?? invited.username,
  signedIn: person !== undefined,
});

/**
 * The people let in to trail, as the People page lists them: the owner once
 * they have signed in, then each invite, oldest first. Reads only.
 */
export function listPeople(db: Db): PersonListing[] {
  const owner = db.select().from(actor).where(eq(actor.isOwner, true)).get();
  const humans = db.select().from(actor).where(eq(actor.kind, "human")).all();
  const invites = db
    .select()
    .from(invite)
    .orderBy(asc(invite.createdAt), asc(invite.id))
    .all();
  return [
    ...(owner ? [listing(owner, { username: null, email: null })] : []),
    // a GitHub invite is the account that claimed it; an email invite, the person its address let in
    ...invites.map((i) =>
      listing(
        humans.find((h) =>
          i.email === null
            ? i.githubId !== null && h.githubId === i.githubId
            : h.email === i.email,
        ),
        i,
      ),
    ),
  ];
}
