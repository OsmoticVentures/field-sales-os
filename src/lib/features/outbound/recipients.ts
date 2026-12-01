/** Who a drafted email goes to. Kept apart from compose.ts so a test can import it bare. */

type Addressee = { email: string | null };

/** Most addresses one draft goes to. Enough for a store email, a note email and one person; a chain's
 *  whole buyer list is not one email. */
export const MAX_RECIPIENTS = 3;

const ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const addressesIn = (s: string | null | undefined): string[] => (s ?? "").match(ADDRESS)?.map((e) => e.toLowerCase()) ?? [];

/**
 * Who a draft goes to, as one "a; b" line. Juan, 2026-12-01, after a store email bounced and the
 * store's other address on file worked: "always send to both in these cases, especially when i say
 * in a visit note what their email is thats the one i want you to use."
 *
 * So every address we hold for this store goes on, deduplicated, in this order: the ones written in
 * the visit note (his word, first and never dropped), the person's own, then, when that person has
 * none, the addresses other contacts here gave us (the store Gmail a clerk wrote down), then the
 * store's general address. One dead address on file can no longer be the only one an email tries.
 */
export function recipientsFor(
  noteText: string,
  contact: Addressee | null,
  contacts: Addressee[],
  storeEmail: string | null,
): string | null {
  const others = contact && addressesIn(contact.email).length ? [] : contacts.flatMap((c) => addressesIn(c.email));
  const all = [...new Set([...addressesIn(noteText), ...addressesIn(contact?.email), ...others, ...addressesIn(storeEmail)])];
  return all.length ? all.slice(0, MAX_RECIPIENTS).join("; ") : null;
}
